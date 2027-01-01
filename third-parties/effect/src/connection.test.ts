import { RpcError, Status } from '@ydbjs/grpc'
import { QueryClient } from '@ydbjs/query'
import { Effect, Exit, Fiber, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { expect, test } from 'vitest'

import {
	onAbort,
	resultPart,
	startClientServer,
} from '../../../packages/query/src/client.fixtures.ts'
import { layer } from './index.js'

test('a borrowed client cannot start an independent operation inside its SDK callback', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using queryClient = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let read = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		return yield* sql`SELECT 1`
	}).pipe(Effect.provide(layer({ queryClient })))
	await queryClient.retryTransaction({ signal }, async () => {
		let error = await Effect.runPromise(Effect.flip(read), { signal })
		expect(error.message).toContain('same YDB QueryClient')
	})
	expect(server.executions).toHaveLength(0)
	expect(await Effect.runPromise(read, { signal })).toEqual([{ id: 1 }])
})

// Hold or drop just the commit reply. The client cannot infer the durable outcome.
test.for(['lost', 'stalled'] as const)(
	'a %s commit reply never replays the body or runs afterCommit',
	async (reply, { signal }) => {
		using server = await startClientServer({
			async commitTransaction(_request, context) {
				if (reply === 'stalled') await onAbort(context.signal)
				throw new RpcError(Status.UNAVAILABLE, 'commit response lost')
			},
		})
		await using queryClient = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
		let callbacks = 0
		let program = Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let write = Effect.gen(function* () {
				yield* sql`UPSERT INTO items (id) VALUES (1)`
				yield* sql.afterCommit(
					Effect.sync(() => {
						callbacks++
					})
				)
			})
			let failure = yield* Effect.flip(sql.withTransaction(write))
			expect(failure.reason.operation).toBe('commit')
			expect(failure.isRetryable).toBe(false)
			expect(failure.reason.cause).toMatchObject(
				reply === 'lost' ? { code: Status.UNAVAILABLE } : { name: 'TimeoutError' }
			)
			expect(yield* sql`SELECT 1 AS id`).toEqual([{ id: 1 }])
		})
		await Effect.runPromise(
			Effect.provide(program, layer({ queryClient, commitTimeoutMs: 500 })),
			{ signal }
		)
		expect(server.begins).toHaveLength(1)
		expect(server.commits).toHaveLength(1)
		expect(callbacks).toBe(0)
	}
)

test('interrupting a pending stream read cancels the RPC and permits the next query', async ({
	signal,
}) => {
	let reading = Promise.withResolvers<void>()
	let cancelled = Promise.withResolvers<void>()
	using server = await startClientServer({
		async *executeQuery(request, context) {
			if (request.query.case === 'queryContent' && request.query.value.text === 'SELECT 1') {
				reading.resolve()
				await onAbort(context.signal)
				cancelled.resolve()
				return
			}
			yield resultPart([2])
		},
	})
	await using queryClient = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let fiber = yield* sql`SELECT 1`.stream.pipe(Stream.runDrain, Effect.forkChild)
		yield* Effect.raceFirst(
			Effect.promise(() => reading.promise),
			Fiber.join(fiber)
		)
		yield* Fiber.interrupt(fiber)
		expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
		yield* Effect.promise(() => cancelled.promise)
		expect(yield* sql`SELECT 2`).toEqual([{ id: 2 }])
	})
	await Effect.runPromise(Effect.provide(program, layer({ queryClient })), { signal })
	expect(server.executions).toHaveLength(2)
})

test('a truncated result is only available through raw', async ({ signal }) => {
	using server = await startClientServer({
		async *executeQuery() {
			let part = resultPart([1])
			part.resultSet!.truncated = true
			yield part
		},
	})
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let statement = sql`SELECT id FROM items`
		expect((yield* Effect.flip(statement)).message).toContain('truncated')
		expect((yield* Effect.flip(Stream.runCollect(statement.stream))).message).toContain(
			'truncated'
		)
		expect(yield* statement.raw).toMatchObject({ resultSets: [{ truncated: true }] })
	})
	await Effect.runPromise(Effect.provide(program, layer({ driver: server.driver })), { signal })
})

test('an aborted session cannot replace the original transaction body error', async ({
	signal,
}) => {
	using server = await startClientServer()
	using queryClient = new QueryClient(server.driver)
	let failure = { _tag: 'Rejected' }
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let body = Effect.sync(() => queryClient.destroy()).pipe(
			Effect.andThen(Effect.fail(failure))
		)
		expect(yield* Effect.flip(sql.withTransaction(body))).toBe(failure)
	})
	await Effect.runPromise(Effect.provide(program, layer({ queryClient })), { signal })
	expect(server.commits).toHaveLength(0)
})
