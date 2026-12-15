import { create } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { abortable } from '@ydbjs/abortable'
import {
	DiscoveryServiceDefinition,
	ListEndpointsResponseSchema,
	ListEndpointsResultSchema,
} from '@ydbjs/api/discovery'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import {
	CommitTransactionResponseSchema,
	CreateSessionResponseSchema,
	QueryServiceDefinition,
	SessionStateSchema,
} from '@ydbjs/api/query'
import { Driver } from '@ydbjs/core'
import { RpcError, Status as RpcStatus, Server } from '@ydbjs/grpc'
import { expect, test } from 'vitest'

import { onAbort, resultPart, startClientServer } from './client.fixtures.ts'
import { QueryClient } from './client.ts'
import { SessionPool } from './session-pool.ts'

// ydbd ends AttachSession immediately after the hint, independently of the active RPC.
function shutdown(hint: 'nodeShutdown' | 'sessionShutdown') {
	let send = Promise.withResolvers<void>()
	let ended = Promise.withResolvers<void>()
	return {
		async *attachSession(request: { sessionId: string }, context: { signal: AbortSignal }) {
			yield create(SessionStateSchema, { status: Status.SUCCESS })
			if (request.sessionId !== 'client-session-1') {
				await onAbort(context.signal)
				return
			}
			await abortable(context.signal, send.promise)
			yield create(SessionStateSchema, {
				status: Status.SUCCESS,
				sessionHint: { case: hint, value: {} },
			})
		},
		hooks: {
			onCall({ method }: { method: string }) {
				if (method === QueryServiceDefinition.attachSession.path)
					return () => ended.resolve()
				return undefined
			},
		},
		async notify(signal: AbortSignal) {
			send.resolve()
			await abortable(signal, ended.promise)
		},
	}
}

test.for(['sessionShutdown', 'nodeShutdown'] as const)(
	'%s preserves the running query and prevents reuse inside and after the callback',
	async (hint, tc) => {
		let event = shutdown(hint)
		using server = await startClientServer(
			{
				attachSession: event.attachSession,
				async *executeQuery(_request, context) {
					await event.notify(context.signal)
					yield resultPart([42])
				},
			},
			{ hooks: event.hooks }
		)
		using client = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
		let options = { signal: tc.signal, retry: { budget: 1 } }
		await client.retrySession(options, async (session) => {
			let result = await session.execute('SELECT 42')
			expect(result.resultSets[0]?.rows).toEqual([{ id: 42 }])
			await expect(session.execute('SELECT 2')).rejects.toMatchObject({
				reason: hint === 'nodeShutdown' ? 'node_shutdown' : 'session_shutdown',
			})
		})
		expect(server.executions).toHaveLength(1)
		let next = await client.retrySession(options, async (session) => session.sessionId)
		expect(next).toBe('client-session-2')
		expect(server.deleted).toEqual([])
	}
)

test('a draining lease holds its pool slot until release, then the waiter gets a new session', async (tc) => {
	let event = shutdown('sessionShutdown')
	using server = await startClientServer(
		{ attachSession: event.attachSession },
		{ hooks: event.hooks }
	)
	using pool = new SessionPool(server.driver, { maxSize: 1 })
	using first = await pool.acquire(tc.signal)
	await event.notify(tc.signal)
	let waiting = pool.acquire(tc.signal)
	expect(pool.stats).toMatchObject({ busy: 1, creating: 0, waiting: 1 })
	expect(first.signal.aborted).toBe(false)

	first[Symbol.dispose]()
	using next = await waiting
	expect(next.session.id).not.toBe(first.session.id)
	expect(pool.stats).toMatchObject({ busy: 1, waiting: 0 })
	expect(server.createCount).toBe(2)
})

test('shutdown during commit preserves a confirmed commit without replay or rollback', async (tc) => {
	let event = shutdown('nodeShutdown')
	using server = await startClientServer(
		{
			attachSession: event.attachSession,
			async commitTransaction(_request, context) {
				await event.notify(context.signal)
				return create(CommitTransactionResponseSchema, { status: Status.SUCCESS })
			},
		},
		{ hooks: event.hooks }
	)
	using client = new QueryClient(server.driver)
	let result = await client.retryTransaction(
		{ signal: tc.signal, idempotent: true },
		async () => 42
	)
	expect(result).toBe(42)
	expect(server.commits).toHaveLength(1)
	expect(server.rollbacks).toHaveLength(0)
})

test('a shutdown hint cannot resolve an unknown commit outcome', async (tc) => {
	let event = shutdown('nodeShutdown')
	using server = await startClientServer(
		{
			attachSession: event.attachSession,
			async commitTransaction(_request, context) {
				await event.notify(context.signal)
				throw new RpcError(RpcStatus.UNAVAILABLE, 'commit response lost')
			},
		},
		{ hooks: event.hooks }
	)
	using client = new QueryClient(server.driver)
	await expect(
		client.retryTransaction({ signal: tc.signal }, async () => 42)
	).rejects.toMatchObject({ code: RpcStatus.UNAVAILABLE, message: 'commit response lost' })
	expect(server.commits).toHaveLength(1)
})

test('shutdown before commit prevents a new commit RPC', async (tc) => {
	let event = shutdown('sessionShutdown')
	using server = await startClientServer(
		{ attachSession: event.attachSession },
		{ hooks: event.hooks }
	)
	using client = new QueryClient(server.driver)
	await expect(
		client.retryTransaction({ signal: tc.signal }, async () => {
			await event.notify(tc.signal)
		})
	).rejects.toMatchObject({ reason: 'session_shutdown' })
	expect(server.commits).toHaveLength(0)
})

test.for([
	{ hint: 'sessionShutdown', owner: 1n, next: 1n },
	{ hint: 'nodeShutdown', owner: 1n, next: 2n },
	// An owner absent from discovery is reached through the local proxy.
	{ hint: 'nodeShutdown', owner: 3n, next: 1n },
] as const)(
	'$hint from owner $owner retires the idle session and routes CreateSession to $next',
	async ({ hint, owner, next }, tc) => {
		let event = shutdown(hint)
		using local = new Server()
		using remote = new Server()
		let created: bigint[] = []
		for (let [nodeId, server] of [
			[1n, local],
			[2n, remote],
		] as const) {
			server.add(QueryServiceDefinition, {
				createSession() {
					created.push(nodeId)
					return create(CreateSessionResponseSchema, {
						status: Status.SUCCESS,
						sessionId: 'client-session-' + created.length,
						nodeId: created.length === 1 ? owner : nodeId,
					})
				},
				attachSession: event.attachSession,
			})
		}
		let address = '127.0.0.1'
		local.add(DiscoveryServiceDefinition, {
			listEndpoints() {
				return create(ListEndpointsResponseSchema, {
					operation: {
						ready: true,
						status: Status.SUCCESS,
						result: anyPack(
							ListEndpointsResultSchema,
							create(ListEndpointsResultSchema, {
								selfLocation: 'A',
								endpoints: [
									{ nodeId: 1, address, port: localPort, location: 'A' },
									{ nodeId: 2, address, port: remotePort, location: 'B' },
								],
							})
						),
					},
				})
			},
		})
		let localPort = await local.listen(address + ':0')
		let remotePort = await remote.listen(address + ':0')
		using driver = new Driver(`grpc://${address}:${localPort}/local`, {
			'ydb.sdk.locality_enabled': true,
			hooks: event.hooks,
		})
		using client = new QueryClient(driver)
		let acquire = () => client.retrySession({ signal: tc.signal }, async (s) => s.sessionId)
		expect(await acquire()).toBe('client-session-1')
		await event.notify(tc.signal)
		expect(await acquire()).toBe('client-session-2')
		expect(created).toEqual([1n, next])
	}
)
