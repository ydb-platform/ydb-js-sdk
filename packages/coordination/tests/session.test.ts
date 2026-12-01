import { beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import {
	CoordinationClient,
	type CoordinationSession,
	LeaseReleasedError,
	SessionClosedError,
} from '@ydbjs/coordination'

declare module 'vitest' {
	export interface ProvidedContext {
		connectionString: string
	}
}

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})

await driver.ready()

let client = new CoordinationClient(driver)

let testNodePath: string
let session: CoordinationSession

beforeEach(async () => {
	let suffix = `${Date.now()}-${Math.floor(Math.random() * 0xffff).toString(16)}`
	testNodePath = `/local/test-coord-session-${suffix}`

	await client.createNode(testNodePath, {}, AbortSignal.timeout(5000))
	session = await client.createSession(testNodePath, {}, AbortSignal.timeout(5000))

	onTestFinished(async () => {
		session.destroy()
		await client.dropNode(testNodePath, AbortSignal.timeout(5000)).catch(() => {})
	})
})

// ── Session lifecycle ────────────────────────────────────────────────────────

test('cancelling an idle watch releases its pending read without changing the semaphore', async (tc) => {
	let semaphore = session.semaphore('watch-cancel')
	await semaphore.create({ limit: 1 }, tc.signal)
	let caller = new AbortController()
	let reason = new Error('stop observing')
	let watch = semaphore.watch({ data: true }, caller.signal)[Symbol.asyncIterator]()
	expect((await watch.next()).done).toBe(false)
	let pending = watch.next().catch((error: unknown) => error)
	caller.abort(reason)
	expect(
		await Promise.race([pending, new Promise<void>((resolve) => setImmediate(resolve))])
	).toBe(reason)
	await expect(watch.return?.()).resolves.toMatchObject({ done: true })
	expect(session.status).toBe('ready')
})

test('an already cancelled watch keeps the active subscription', async (tc) => {
	let semaphore = session.semaphore('watch-replace')
	await semaphore.create({ limit: 1 }, tc.signal)
	let original = semaphore.watch({ data: true }, tc.signal)[Symbol.asyncIterator]()
	await original.next()
	let change = original.next()
	let cancelled = new Error('already cancelled')
	let invalid = semaphore.watch({ data: true }, AbortSignal.abort(cancelled))
	await expect(invalid[Symbol.asyncIterator]().next()).rejects.toBe(cancelled)
	await semaphore.update(Uint8Array.of(42), tc.signal)
	let changed = await change
	expect(changed.done).toBe(false)
	expect(Array.from(changed.value!.data)).toEqual([42])
	await original.return?.()
})

test('a pre-cancelled release leaves the lease available for disposal', async (tc) => {
	let semaphore = session.semaphore('release')
	await semaphore.create({ limit: 1 }, tc.signal)
	await using held = await semaphore.acquire({}, tc.signal)
	let reason = new Error('no time to release')
	await expect(held.release(AbortSignal.abort(reason))).rejects.toBe(reason)
	await held[Symbol.asyncDispose]()
	let description = await semaphore.describe({ owners: true }, tc.signal)
	expect(description.owners).toHaveLength(0)
})

test('a pre-cancelled resignation leaves leadership available for disposal', async (tc) => {
	let semaphore = session.semaphore('resign')
	await semaphore.create({ limit: 1 }, tc.signal)
	await using leadership = await session.election('resign').campaign(Uint8Array.of(1), tc.signal)
	let reason = new Error('no time to resign')
	await expect(leadership.resign(AbortSignal.abort(reason))).rejects.toBe(reason)
	await leadership[Symbol.asyncDispose]()
	let description = await semaphore.describe({ owners: true }, tc.signal)
	expect(description.owners).toHaveLength(0)
})

test('session is ready after createSession', () => {
	expect(session.status).toBe('ready')
	expect(session.sessionId).not.toBeNull()
	expect(session.signal.aborted).toBe(false)
})

test('close transitions to closed and aborts signal', async () => {
	await session.close(AbortSignal.timeout(5000))

	expect(session.status).toBe('closed')
	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBeInstanceOf(SessionClosedError)
})

test('destroy transitions to closed and aborts signal with reason', async () => {
	let reason = new Error('test destroy')
	session.destroy(reason)

	// Give FSM time to finalize
	await new Promise((r) => setTimeout(r, 100))

	expect(session.status).toBe('closed')
	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBe(reason)
})

test('session.signal stays alive while session is ready', () => {
	expect(session.signal.aborted).toBe(false)
})

// ── Lease signal ─────────────────────────────────────────────────────────────

test('lease.signal aborts with LeaseReleasedError after release', async () => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, AbortSignal.timeout(5000))
	let lease = await sem.acquire({ count: 1 }, AbortSignal.timeout(5000))

	expect(lease.signal.aborted).toBe(false)

	await lease.release(AbortSignal.timeout(5000))

	expect(lease.signal.aborted).toBe(true)
	expect(lease.signal.reason).toBeInstanceOf(LeaseReleasedError)
})

test('lease.signal is independent from session.signal', async () => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, AbortSignal.timeout(5000))
	let lease = await sem.acquire({ count: 1 }, AbortSignal.timeout(5000))

	session.destroy()
	await new Promise((r) => setTimeout(r, 100))

	// Session is dead, but lease.signal is its own AC — not linked
	expect(session.signal.aborted).toBe(true)
	expect(lease.signal.aborted).toBe(false)
})

test('double release is idempotent', async () => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, AbortSignal.timeout(5000))
	let lease = await sem.acquire({ count: 1 }, AbortSignal.timeout(5000))

	await lease.release(AbortSignal.timeout(5000))
	// Second release should not throw
	await expect(lease.release(AbortSignal.timeout(5000))).resolves.toBeUndefined()
})

// ── User signal cancellation ─────────────────────────────────────────────────

test('user signal cancels pending acquire without killing session', async () => {
	let name = `sem-${Date.now()}`

	let semA = session.semaphore(name)
	await semA.create({ limit: 1 }, AbortSignal.timeout(5000))

	// Session A fills the semaphore
	let lease = await semA.acquire({ count: 1 }, AbortSignal.timeout(5000))

	// Session B tries to acquire — will block because A holds the only token
	await using sessionB = await client.createSession(testNodePath, {}, AbortSignal.timeout(5000))
	let semB = sessionB.semaphore(name)

	let userAC = new AbortController()
	let acquirePromise = semB.acquire({ count: 1, waitTimeout: 30000 }, userAC.signal)

	// Cancel after a short delay
	setTimeout(() => userAC.abort(new Error('user cancelled')), 200)

	await expect(acquirePromise).rejects.toBeDefined()

	// Both sessions still alive
	expect(session.status).toBe('ready')
	expect(sessionB.status).toBe('ready')

	await lease.release(AbortSignal.timeout(5000))
})

test('openSession finishes when the caller cancels between iterations', async ({ signal }) => {
	let controller = new AbortController()
	let sessions = client.openSession(
		testNodePath,
		{},
		AbortSignal.any([signal, controller.signal])
	)
	let iterator = sessions[Symbol.asyncIterator]()
	let first = await iterator.next()
	expect(first.done).toBe(false)

	controller.abort()
	await expect(iterator.next()).resolves.toMatchObject({ done: true })
})
