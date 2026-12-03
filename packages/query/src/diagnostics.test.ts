import { expect, test } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import { channel as dc, tracingChannel } from 'node:diagnostics_channel'
import { createServer } from 'nice-grpc'
import { create } from '@bufbuild/protobuf'

import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	CreateSessionResponseSchema,
	DeleteSessionResponseSchema,
	QueryServiceDefinition,
	SessionStateSchema,
} from '@ydbjs/api/query'
import { Driver } from '@ydbjs/core'

import { SessionPool } from './session-pool.ts'

// ── Minimal query server harness ──────────────────────────────────────────────

async function startServer() {
	let nextId = 0
	let attachCtrls = new Map<string, AbortController>()

	let server = createServer()
	server.add(
		{
			createSession: QueryServiceDefinition.createSession,
			deleteSession: QueryServiceDefinition.deleteSession,
			attachSession: QueryServiceDefinition.attachSession,
		},
		{
			async createSession() {
				let sessionId = `ses-${++nextId}`
				attachCtrls.set(sessionId, new AbortController())
				return create(CreateSessionResponseSchema, {
					status: StatusIds_StatusCode.SUCCESS,
					sessionId,
					nodeId: 1n,
				})
			},
			async deleteSession(req) {
				attachCtrls.get(req.sessionId)?.abort()
				return create(DeleteSessionResponseSchema, {
					status: StatusIds_StatusCode.SUCCESS,
				})
			},
			async *attachSession(req, ctx) {
				let serverCtrl = attachCtrls.get(req.sessionId) ?? new AbortController()
				yield create(SessionStateSchema, { status: StatusIds_StatusCode.SUCCESS })
				await new Promise<void>((resolve) => {
					ctx.signal.addEventListener('abort', () => resolve(), { once: true })
					serverCtrl.signal.addEventListener('abort', () => resolve(), { once: true })
				})
			},
		}
	)

	let port = await server.listen('127.0.0.1:0')
	let driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.enable_discovery': false,
	})

	return {
		driver,
		breakSession(id: string) {
			attachCtrls.get(id)?.abort()
		},
		async [Symbol.asyncDispose]() {
			driver.close()
			await server.shutdown()
		},
	}
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Subscribe to a plain channel; returned object is `Disposable`. */
function collect(name: string): { payloads: unknown[] } & Disposable {
	let payloads: unknown[] = []
	let fn = (msg: unknown) => payloads.push(structuredClone(msg))
	let channel = dc(name)
	channel.subscribe(fn)
	return {
		payloads,
		[Symbol.dispose]() {
			channel.unsubscribe(fn)
		},
	}
}

/** Subscribe to a tracing channel; capture start / asyncEnd / error contexts. */
function collectTrace(name: string): {
	start: object[]
	asyncEnd: object[]
	error: (object & { error: unknown })[]
} & Disposable {
	let ch = tracingChannel(name)
	let start: object[] = []
	let asyncEnd: object[] = []
	let error: (object & { error: unknown })[] = []
	let handlers = {
		start: (ctx: any) => start.push({ ...ctx }),
		asyncEnd: (ctx: any) => asyncEnd.push({ ...ctx }),
		error: (ctx: any) => error.push({ ...ctx }),
	}
	ch.subscribe(handlers as any)
	return {
		start,
		asyncEnd,
		error,
		[Symbol.dispose]() {
			ch.unsubscribe(handlers as any)
		},
	}
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test('acquisition and queue diagnostics survive collection between subscriptions', async (tc) => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	let first = await pool.acquire(tc.signal)
	let queued = pool.acquire(tc.signal)
	first[Symbol.dispose]()
	let second = await queued
	second[Symbol.dispose]()

	await setImmediate()
	globalThis.gc!()

	// Subscribe before the collected channels' finalizers get their next turn.
	using acquired = collect('ydb:query.session.acquired')
	using enqueued = collect('ydb:query.session.waiter.enqueued')
	await setImmediate()

	let lease = await pool.acquire(tc.signal)
	let waiting = pool.acquire(tc.signal)
	lease[Symbol.dispose]()
	let successor = await waiting
	successor[Symbol.dispose]()

	expect(acquired.payloads).toHaveLength(2)
	expect(enqueued.payloads).toHaveLength(1)
})

test('publishes ydb:query.session.created with sessionId and nodeId after pool.acquire()', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	using created = collect('ydb:query.session.created')

	let lease = await pool.acquire()
	lease[Symbol.dispose]()

	expect(created.payloads).toHaveLength(1)
	expect(created.payloads[0]).toMatchObject({
		sessionId: expect.stringContaining('ses-'),
		nodeId: 1n,
	})
})

test('publishes ydb:query.session.closed with reason=stream_closed when the server kills the attach stream', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	let lease = await pool.acquire()
	let sessionId = lease.id
	lease[Symbol.dispose]()

	using closed = collect('ydb:query.session.closed')

	srv.breakSession(sessionId)
	// Give the attach-stream abort time to propagate.
	await new Promise((r) => setTimeout(r, 60))

	expect(closed.payloads).toHaveLength(1)
	expect(closed.payloads[0]).toMatchObject({
		sessionId,
		reason: 'stream_closed',
	})
})

test('publishes ydb:query.session.closed with reason=pool_close once per session on pool.close()', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 2 })

	// Two sessions in the pool (idle after release).
	let a = await pool.acquire()
	let b = await pool.acquire()
	a[Symbol.dispose]()
	b[Symbol.dispose]()

	using closed = collect('ydb:query.session.closed')

	await pool.close()

	// Exactly two events — one per session — and never doubled by the
	// eviction listener (the pool detaches it before tearing down).
	expect(closed.payloads).toHaveLength(2)
	for (let p of closed.payloads) {
		expect(p).toMatchObject({
			sessionId: expect.stringContaining('ses-'),
			nodeId: 1n,
			reason: 'pool_close',
		})
		expect(typeof (p as any).uptime).toBe('number')
	}
})

test('release of a checked-out session after pool.close() fires ydb:query.session.closed exactly once', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	// Hold the session — do not release it before close().
	let lease = await pool.acquire()

	using closed = collect('ydb:query.session.closed')

	// Race: pool.close() flips this.closed and awaits in-flight creates.
	// While that promise pends, drop the lease so release() takes the
	// closed-pool branch, which calls session.close() and would re-fire
	// the stream_* reason through the eviction listener if it were still attached.
	let closing = pool.close()
	lease[Symbol.dispose]()
	await closing

	expect(closed.payloads).toHaveLength(1)
	expect(closed.payloads[0]).toMatchObject({ reason: 'pool_close' })
})

test('traces tracing:ydb:query.session.create with driver identity', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	using trace = collectTrace('tracing:ydb:query.session.create')

	let lease = await pool.acquire()
	lease[Symbol.dispose]()

	expect(trace.start.length).toBeGreaterThanOrEqual(1)
	expect(trace.asyncEnd.length).toBeGreaterThanOrEqual(1)
	expect(trace.start[0]).toMatchObject({ driver: { database: '/local' } })
})

test('publishes ydb:query.session.pool.opened once with config snapshot', async () => {
	await using srv = await startServer()

	using opened = collect('ydb:query.session.pool.opened')

	await using pool = new SessionPool(srv.driver, { maxSize: 7, minSize: 2 })
	expect(pool.closed).toBe(false)

	expect(opened.payloads).toHaveLength(1)
	expect(opened.payloads[0]).toMatchObject({
		driver: { database: '/local' },
		maxSize: 7,
		minSize: 2,
	})
})

test('traces tracing:ydb:query.session.delete with reason=pool_close on pool.close()', async () => {
	await using srv = await startServer()
	await using p = new SessionPool(srv.driver, { maxSize: 1 })

	let lease = await p.acquire()
	let sessionId = lease.id
	lease[Symbol.dispose]()

	using trace = collectTrace('tracing:ydb:query.session.delete')

	await p.close()

	let completedDeletes = () => trace.asyncEnd.length
	await expect.poll(completedDeletes).toBe(1)

	expect(trace.start.length).toBe(1)
	expect(trace.start[0]).toMatchObject({
		driver: { database: '/local' },
		sessionId,
		reason: 'pool_close',
	})
	expect((trace.start[0] as { uptime: number }).uptime).toBeGreaterThanOrEqual(0)
})

test('publishes ydb:query.session.pool.closed on close', async () => {
	await using srv = await startServer()
	await using p = new SessionPool(srv.driver, { maxSize: 1 })

	using closed = collect('ydb:query.session.pool.closed')

	await p.close()

	expect(closed.payloads).toHaveLength(1)
	expect(closed.payloads[0]).toMatchObject({ driver: { database: '/local' } })
})

test('traces tracing:ydb:query.session.acquire with driver identity', async () => {
	await using srv = await startServer()
	await using pool = new SessionPool(srv.driver, { maxSize: 1 })

	// Pre-warm so acquire goes through fast path; tracePromise still wraps.
	let warm = await pool.acquire()
	warm[Symbol.dispose]()

	using trace = collectTrace('tracing:ydb:query.session.acquire')

	let { sessionAcquireCh } = await import('./session-pool.ts')
	let lease = await sessionAcquireCh.tracePromise(() => pool.acquire(), {
		driver: srv.driver.identity,
	})
	lease[Symbol.dispose]()

	expect(trace.start.length).toBeGreaterThanOrEqual(1)
	expect(trace.asyncEnd.length).toBeGreaterThanOrEqual(1)
	expect(trace.start[0]).toMatchObject({ driver: { database: '/local' } })
})
