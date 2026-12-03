import { expect, test } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { tracingChannel } from 'node:diagnostics_channel'
import { create } from '@bufbuild/protobuf'
import { abortable, linkSignals, withResolvers } from '@ydbjs/abortable'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	BeginTransactionResponseSchema,
	CommitTransactionResponseSchema,
	DeleteSessionResponseSchema,
	ExecuteQueryResponsePartSchema,
	QueryServiceDefinition,
	RollbackTransactionResponseSchema,
	SessionStateSchema,
} from '@ydbjs/api/query'
import { type TX, query } from './index.ts'
import { QueryClient } from './client.ts'
import { startClientServer } from './client.fixtures.ts'
import { SessionPool, SessionPoolClosedError } from './session-pool.ts'

test('close drains active and queued queries and leaves the shared driver usable', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	let executions = 0
	using srv = await startClientServer({
		async *executeQuery(_request, context) {
			executions++
			entered.resolve()
			await abortable(context.signal, finish.promise)
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver, { poolOptions: { maxSize: 1 } })
	let sql = query(client)
	let first = sql`SELECT 1`.signal(tc.signal).then((result) => result)
	await entered.promise
	let second = sql`SELECT 2`.signal(tc.signal).then((result) => result)
	let closed = false
	let closing = client.close().then(() => {
		closed = true
		return undefined
	})
	let rejected = sql`SELECT 3`.signal(tc.signal).then((result) => result)

	await expect(rejected).rejects.toBeInstanceOf(SessionPoolClosedError)
	expect(closed).toBe(false)
	expect(srv.deleted).toEqual([])
	finish.resolve()
	await first
	await second
	await closing

	expect(executions).toBe(2)
	expect(srv.deleted).toHaveLength(1)
	await using other = query(srv.driver)
	await other`SELECT 4`.signal(tc.signal)
	expect(executions).toBe(3)
})

test('destroy cancels active and queued queries without deleting sessions or emitting callbacks', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	let cancelled = withResolvers<void>()
	using srv = await startClientServer({
		async *executeQuery(_request, context) {
			entered.resolve()
			context.signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
			await abortable(context.signal, finish.promise)
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver, { poolOptions: { maxSize: 1 } })
	let sql = query(client)
	let callbacks: string[] = []
	let statement = sql`SELECT ${'retained-parameter'}`.signal(tc.signal)
	statement.on('done', () => callbacks.push('done'))
	statement.on('error', () => callbacks.push('error'))
	let first = statement.then(
		() => undefined,
		(error) => error
	)
	await entered.promise
	let second = sql`SELECT 2`.signal(tc.signal).then(
		() => undefined,
		(error) => error
	)
	let closing = client.close()
	client.destroy()

	expect(statement.active).toBe(false)
	expect(statement.parameters).toEqual({})
	expect(statement.eventNames()).toEqual([])
	let results = await Promise.all([first, second])
	for (let result of results) expect(result).toBeInstanceOf(Error)
	await cancelled.promise
	await closing
	expect(callbacks).toEqual([])
	expect(srv.deleted).toEqual([])

	finish.resolve()
	await using other = query(srv.driver)
	await other`SELECT 3`.signal(tc.signal)
})

test('close lets an accepted transaction finish its body, nested queries and commit', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	let calls: string[] = []
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
		async *executeQuery() {
			calls.push('query')
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
		async commitTransaction() {
			calls.push('commit')
			return create(CommitTransactionResponseSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let transaction = sql.begin({ signal: tc.signal }, async (tx, signal) => {
		await tx`SELECT 1`
		entered.resolve()
		await abortable(signal, finish.promise)
		await tx`SELECT 2`
		return 'completed'
	})
	await entered.promise
	let closing = client.close()
	let rejected = sql.begin({ signal: tc.signal }, async () => 'unexpected')
	await expect(rejected).rejects.toBeInstanceOf(SessionPoolClosedError)
	expect(calls).toEqual(['query'])
	finish.resolve()
	expect(await transaction).toBe('completed')
	await closing
	expect(calls).toEqual(['query', 'query', 'commit'])
	expect(srv.deleted).toHaveLength(1)
})

test('destroy aborts a transaction without starting rollback or session deletion', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	let rollbacks = 0
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
		async rollbackTransaction() {
			rollbacks++
			return create(RollbackTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
			})
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let transaction = sql.begin({ signal: tc.signal }, async (_tx, signal) => {
		entered.resolve()
		await abortable(signal, finish.promise)
	})
	let failure = transaction.catch((error: unknown) => error)
	await entered.promise
	client.destroy()
	expect(await failure).toBeInstanceOf(Error)
	await client.close()
	expect(rollbacks).toBe(0)
	expect(srv.deleted).toEqual([])
})

test('ordinary transaction cancellation still rolls back and close waits for cleanup', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	let rollbackEntered = withResolvers<void>()
	let finishRollback = withResolvers<void>()
	let closeHookEntered = withResolvers<void>()
	let finishCloseHook = withResolvers<void>()
	let rollbackSignal: AbortSignal | undefined
	let closedTransactions: boolean[] = []
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
		async rollbackTransaction(_request, context) {
			rollbackSignal = context.signal
			rollbackEntered.resolve()
			await abortable(context.signal, finishRollback.promise)
			return create(RollbackTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
			})
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let cancellation = new AbortController()
	using caller = linkSignals(cancellation.signal, tc.signal)
	let transaction = sql.begin({ signal: caller.signal }, async (tx, signal) => {
		tx.onClose(async (committed) => {
			closedTransactions.push(committed)
			closeHookEntered.resolve()
			await finishCloseHook.promise
		})
		entered.resolve()
		await abortable(signal, finish.promise)
	})
	let failure = transaction.catch((error: unknown) => error)
	await entered.promise
	cancellation.abort(new Error('caller cancelled'))
	await rollbackEntered.promise
	expect(await failure).toBeInstanceOf(Error)
	let closed = false
	let closing = client.close().then(() => {
		closed = true
		return undefined
	})
	let observer = srv.driver.createClient(QueryServiceDefinition)
	await observer.beginTransaction({ sessionId: 'barrier' }, { signal: tc.signal })
	expect(rollbackSignal?.aborted).toBe(false)
	expect(closedTransactions).toEqual([])
	expect(closed).toBe(false)
	expect(srv.deleted).toEqual([])
	finishRollback.resolve()
	await closeHookEntered.promise
	await closing
	finishCloseHook.resolve()
	expect(closedTransactions).toEqual([false])
	expect(srv.deleted).toHaveLength(1)
})

test('failed driver readiness releases the query operation and allows close to finish', async (tc) => {
	using srv = await startClientServer()
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	srv.driver.close()
	let statement = sql`SELECT 1`.signal(tc.signal)
	statement.on('error', () => {})
	let failure = statement.then(
		() => undefined,
		(error) => error
	)

	expect(await failure).toBeInstanceOf(Error)
	expect(statement.active).toBe(false)
	await client.close()
	expect(srv.createCount).toBe(0)
})

test('disposing one query clears its retained state without destroying the client', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	using srv = await startClientServer({
		async *executeQuery(_request, context) {
			entered.resolve()
			await abortable(context.signal, finish.promise)
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	await using sql = query(srv.driver)
	let statement = sql`SELECT ${'retained-parameter'}`.signal(tc.signal)
	let callbacks: string[] = []
	statement.on('done', () => callbacks.push('done'))
	statement.on('error', () => callbacks.push('error'))
	let failure = statement.then(
		() => undefined,
		(error) => error
	)
	await entered.promise
	await statement.dispose()

	expect(statement.parameters).toEqual({})
	expect(statement.eventNames()).toEqual([])
	expect(statement.active).toBe(false)
	expect(await failure).toBeDefined()
	expect(callbacks).toEqual([])
	let reused = statement.then(
		() => undefined,
		(error) => error
	)
	expect(await reused).toMatchObject({ message: 'Query has been disposed.' })
	finish.resolve()
	await sql`SELECT 2`.signal(tc.signal)
})

test('invalid query setup does not leave an operation blocking close', async (tc) => {
	let nativeError: unknown
	try {
		AbortSignal.timeout(-1)
	} catch (error) {
		nativeError = error
	}
	if (!(nativeError instanceof Error)) throw new Error('Runtime accepted a negative timeout')

	using srv = await startClientServer()
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let statement = sql`SELECT 1`.timeout(-1).signal(tc.signal)
	let failure = statement.then(
		() => undefined,
		(error) => error
	)

	let error = await failure
	expect(error).toBeInstanceOf(nativeError.constructor)
	expect(error).toMatchObject({ message: nativeError.message })
	expect(statement.active).toBe(false)
	await client.close()
	expect(srv.createCount).toBe(0)
})

test('destroying a query started with execute does not leave an unhandled rejection', async (tc) => {
	using srv = await startClientServer()
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let statement = sql`SELECT 1`.signal(tc.signal)
	statement.execute()
	let failure = statement.then(
		() => undefined,
		(error) => error
	)
	client.destroy()

	expect(await failure).toBeInstanceOf(SessionPoolClosedError)
	await nextTurn()
})

test('destroy rejects an acquisition before a dequeued session becomes a lease', async (tc) => {
	using srv = await startClientServer()
	using pool = new SessionPool(srv.driver)
	let warm = await pool.acquire(tc.signal)
	warm[Symbol.dispose]()
	let pending = pool.acquire(tc.signal)
	pool.destroy()

	await expect(pending).rejects.toBeInstanceOf(SessionPoolClosedError)
	expect(pool.stats.total).toBe(0)
	expect(pool.stats.idle).toBe(0)
})

test('reentrant close shares one shutdown operation', async () => {
	using srv = await startClientServer()
	using pool = new SessionPool(srv.driver)
	let nested: Promise<void> | undefined
	pool.signal.addEventListener(
		'abort',
		() => {
			nested = pool.close()
		},
		{ once: true }
	)
	let closing = pool.close()
	await closing

	expect(nested).toBe(closing)
})

test('destroy stops waiting for a transaction body that ignores cancellation', async (tc) => {
	let entered = withResolvers<void>()
	let body = withResolvers<void>()
	let callbacks: string[] = []
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let transaction = sql.begin({ signal: tc.signal }, async (tx) => {
		tx.onCommit(() => {
			callbacks.push('commit')
		})
		tx.onRollback(() => {
			callbacks.push('rollback')
		})
		tx.onClose(() => {
			callbacks.push('close')
		})
		entered.resolve()
		await body.promise
	})
	let failure = transaction.catch((error: unknown) => error)
	await entered.promise
	client.destroy()

	expect(await failure).toBeInstanceOf(Error)
	await client.close()
	body.reject(new Error('late body rejection'))
	await nextTurn()
	expect(callbacks).toEqual([])
	expect(srv.deleted).toEqual([])
})

test('destroy cancels a pending attach without starting session deletion', async (tc) => {
	let attached = withResolvers<void>()
	let never = withResolvers<void>()
	let deleteCalls = 0
	using srv = await startClientServer({
		async *attachSession(_request, context) {
			attached.resolve()
			await abortable(context.signal, never.promise)
			yield create(SessionStateSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
		async deleteSession() {
			deleteCalls++
			return create(DeleteSessionResponseSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let statement = sql`SELECT 1`.signal(tc.signal)
	let failure = statement.then(
		() => undefined,
		(error) => error
	)
	await attached.promise
	client.destroy()

	expect(await failure).toBeInstanceOf(Error)
	await client.close()
	await nextTurn()
	expect(deleteCalls).toBe(0)
})

test('destroy aborts session deletion already started by close', async (tc) => {
	let deleting = withResolvers<void>()
	let cancelled = withResolvers<void>()
	let never = withResolvers<void>()
	using srv = await startClientServer({
		async *attachSession(_request, context) {
			yield create(SessionStateSchema, { status: StatusIds_StatusCode.SUCCESS })
			await abortable(context.signal, never.promise)
		},
		async *executeQuery() {
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
		async deleteSession(_request, context) {
			context.signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
			deleting.resolve()
			await abortable(context.signal, never.promise)
			return create(DeleteSessionResponseSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	await sql`SELECT 1`.signal(tc.signal)
	let closing = client.close()
	await deleting.promise
	client.destroy()

	await expect(closing).resolves.toBeUndefined()
	await cancelled.promise
})

test('close drains a query accepted before driver readiness and preserves its result', async (tc) => {
	using srv = await startClientServer({
		async *executeQuery() {
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let statement = sql`SELECT 1`.signal(tc.signal).execute()
	await client.close()
	let result = await statement

	expect(result).toEqual([])
	expect(srv.deleted).toHaveLength(1)
})

test('close permits retries of a query already in progress', async (tc) => {
	let firstEntered = withResolvers<void>()
	let failFirst = withResolvers<void>()
	let secondEntered = withResolvers<void>()
	let finishSecond = withResolvers<void>()
	let attempts = 0
	using srv = await startClientServer({
		async *executeQuery(_request, context) {
			attempts++
			if (attempts === 1) {
				firstEntered.resolve()
				await abortable(context.signal, failFirst.promise)
				yield create(ExecuteQueryResponsePartSchema, {
					status: StatusIds_StatusCode.UNAVAILABLE,
				})
				return
			}
			secondEntered.resolve()
			await abortable(context.signal, finishSecond.promise)
			yield create(ExecuteQueryResponsePartSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let statement = sql`SELECT 1`.idempotent().signal(tc.signal)
	let result = statement.then(
		(rows) => rows,
		(error: unknown) => error
	)
	await abortable(tc.signal, firstEntered.promise)
	let closed = false
	let closing = client.close().then(() => {
		closed = true
		return undefined
	})
	failFirst.resolve()
	await abortable(tc.signal, secondEntered.promise)

	expect(attempts).toBe(2)
	expect(closed).toBe(false)
	expect(srv.deleted).toEqual([])
	finishSecond.resolve()
	expect(await result).toEqual([])
	await closing

	expect(closed).toBe(true)
	expect(attempts).toBe(2)
	expect(srv.deleted).toHaveLength(1)
})

test('releases transaction hook captures even when a close hook throws', async (tc) => {
	let failure = new Error('close hook failed')
	let references: WeakRef<() => void>[] = []
	let transactionClient: TX | undefined
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
		async commitTransaction() {
			return create(CommitTransactionResponseSchema, { status: StatusIds_StatusCode.SUCCESS })
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let transaction = sql.begin({ signal: tc.signal }, async (tx) => {
		transactionClient = tx
		let onCommit = () => {}
		let onRollback = () => {}
		let onClose = () => {
			throw failure
		}
		tx.onCommit(onCommit)
		tx.onRollback(onRollback)
		tx.onClose(onClose)
		references.push(new WeakRef(onCommit), new WeakRef(onRollback), new WeakRef(onClose))
	})
	await expect(transaction).rejects.toMatchObject({ committed: true, cause: failure })

	// Keep the client alive without dereferencing targets in the GC jobs.
	for (let iteration = 0; iteration < 5; iteration++) {
		// oxlint-disable-next-line no-await-in-loop
		await nextTurn()
		globalThis.gc!()
	}
	let retained = references.map((reference) => reference.deref())
	expect(retained).toEqual([undefined, undefined, undefined])
	expect(() => transactionClient!.onCommit(() => {})).toThrow(/aborted/i)
})

test('destroy after the begin response prevents the transaction body from starting', async (tc) => {
	using srv = await startClientServer({
		async beginTransaction() {
			return create(BeginTransactionResponseSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				txMeta: { id: 'transaction-1' },
			})
		},
	})
	using client = new QueryClient(srv.driver)
	let sql = query(client)
	let trace = tracingChannel('tracing:ydb:query.begin')
	let destroy = () => client.destroy()
	trace.asyncEnd.subscribe(destroy)
	tc.onTestFinished(() => {
		trace.asyncEnd.unsubscribe(destroy)
	})
	let bodyCalls = 0
	let transaction = sql.begin({ signal: tc.signal }, async () => {
		bodyCalls++
	})
	let failure = transaction.catch((error: unknown) => error)

	expect(await failure).toBeInstanceOf(Error)
	expect(bodyCalls).toBe(0)
	expect(srv.deleted).toEqual([])
})

for (let destroyFrom of ['stats', 'done'] as const) {
	test(`destroy from ${destroyFrom} prevents subsequent query events and results`, async (tc) => {
		using srv = await startClientServer({
			async *executeQuery() {
				yield create(ExecuteQueryResponsePartSchema, {
					status: StatusIds_StatusCode.SUCCESS,
					execStats: {},
				})
			},
		})
		using client = new QueryClient(srv.driver)
		let sql = query(client)
		let events: string[] = []
		let statement = sql`SELECT 1`.signal(tc.signal)
		statement.on('stats', () => {
			events.push('stats')
			if (destroyFrom === 'stats') client.destroy()
		})
		statement.on('done', () => {
			events.push('done')
			if (destroyFrom === 'done') client.destroy()
		})
		statement.on('error', () => {
			events.push('error')
		})
		let failure = statement.then(
			() => undefined,
			(error) => error
		)

		expect(await failure).toBeInstanceOf(Error)
		expect(events).toEqual(destroyFrom === 'stats' ? ['stats'] : ['stats', 'done'])
		expect(statement.eventNames()).toEqual([])
	})
}
