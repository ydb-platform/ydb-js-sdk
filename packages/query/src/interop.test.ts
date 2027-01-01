import { expect, test, vi } from 'vitest'

import { startClientServer } from './client.fixtures.ts'
import { QueryClient, fragment, identifier, join, query } from './index.ts'
import {
	QueryClientSourceError,
	acquireQueryClient,
	compileFragment,
	inQueryScope,
	queryClientOf,
	transactionOf,
} from './interop.ts'

test('a SQL tag lends its existing pool and distinguishes independent query scopes', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let sql = query(client)
	await using other = query(server.driver)

	expect(queryClientOf(sql)).toBe(client)
	expect(inQueryScope(client)).toBe(false)
	await sql.do({ signal }, async () => {
		expect(inQueryScope(client)).toBe(true)
		expect(inQueryScope(queryClientOf(other))).toBe(false)
	})
	expect(inQueryScope(client)).toBe(false)
	expect(() => {
		queryClientOf(sql.bind(null))
	}).toThrow(/SQL tag/)
})

test('nested SQL callbacks retain the nearest scope of each client', async ({ signal }) => {
	using server = await startClientServer()
	await using a = query(server.driver, { poolOptions: { maxSize: 2 } })
	await using b = query(server.driver, { poolOptions: { maxSize: 1 } })
	let clientA = queryClientOf(a)
	let clientB = queryClientOf(b)
	let rollback = new Error('roll back A')

	await expect(
		a.begin({ signal }, async (outer) => {
			await b.do({ signal }, async () => {
				expect(inQueryScope(clientA)).toBe(true)
				expect(inQueryScope(clientB)).toBe(true)
				await b`SELECT 1`
				await a`UPDATE first SET value = 2`

				await a.begin({ signal }, async (inner) => {
					expect(inQueryScope(clientB)).toBe(true)
					await a`UPDATE second SET value = 3`
					expect(server.executions.at(-1)?.txControl?.txSelector.value).toBe(
						inner.transactionId
					)
				})
				await a`UPDATE first SET value = 4`
			})
			expect(inQueryScope(clientB)).toBe(false)
			expect(server.executions[0]!.txControl).toBeUndefined()
			for (let request of [server.executions[1]!, server.executions[3]!]) {
				expect(request.sessionId).toBe(outer.sessionId)
				expect(request.txControl?.txSelector.value).toBe(outer.transactionId)
			}
			throw rollback
		})
	).rejects.toMatchObject({ cause: rollback })
	expect(server.rollbacks).toHaveLength(1)
	expect(server.commits).toHaveLength(1)
	expect(inQueryScope(clientA)).toBe(false)
	expect(inQueryScope(clientB)).toBe(false)
})

test('the SQL transaction and a package share one attempt, including its rollback boundary', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	let client = queryClientOf(sql)
	let failure = new Error('cancel both writes')

	await expect(
		sql.begin({ signal }, async (tx) => {
			let transaction = transactionOf(tx)
			expect(client.ownsTransaction(transaction)).toBe(true)
			expect(inQueryScope(client)).toBe(true)
			expect(() => {
				transactionOf(tx.bind(null))
			}).toThrow(/transaction tag/)
			await tx`UPDATE first`
			await transaction.execute('UPDATE second')
			throw failure
		})
	).rejects.toMatchObject({ cause: failure })
	expect(server.executions).toHaveLength(2)
	expect(server.rollbacks).toHaveLength(1)
	for (let request of server.executions) {
		expect(request.sessionId).toBe(server.rollbacks[0]!.sessionId)
		expect(request.txControl?.txSelector).toEqual({
			case: 'txId',
			value: server.rollbacks[0]!.txId,
		})
	}
	expect(server.commits).toHaveLength(0)
})

test('raw attempts identify only their own clients and preserve outer scopes', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using a = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	await using b = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let tag = query(a)
	let alias = queryClientOf(tag)

	await a.retrySession({ signal }, async (session) => {
		await session.execute('SELECT 1')
		expect(inQueryScope(alias)).toBe(true)
		expect(inQueryScope(b)).toBe(false)

		await b.retryTransaction({ signal }, async (tx) => {
			await tx.execute('SELECT 2')
			expect(inQueryScope(a)).toBe(true)
			expect(inQueryScope(b)).toBe(true)
		})

		expect(inQueryScope(a)).toBe(true)
		expect(inQueryScope(b)).toBe(false)
	})

	expect(inQueryScope(a)).toBe(false)
	expect(inQueryScope(b)).toBe(false)
})

test('raw transactions leave SQL tag binding to explicit SQL scopes', async ({ signal }) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver, { poolOptions: { maxSize: 2 } })
	let sql = query(client)

	await client.retryTransaction({ signal }, async (tx) => {
		expect(inQueryScope(client)).toBe(true)
		await sql`SELECT 1`.signal(signal)
		expect(server.executions[0]?.sessionId).not.toBe(tx.sessionId)
		expect(server.executions[0]?.txControl).toBeUndefined()
	})

	await sql.begin({ signal }, async (outer) => {
		await client.retrySession({ signal }, async () => {
			await sql`SELECT 2`
			expect(server.executions[1]?.txControl?.txSelector.value).toBe(outer.transactionId)
		})
	})
})

test('transaction hooks retain the owning client until the attempt ends', async ({ signal }) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let sql = query(client)
	let hooks: string[] = []
	let failure = new Error('roll back')

	await expect(
		sql.begin({ signal }, async (tx) => {
			tx.onCommit(() => {
				expect(inQueryScope(client)).toBe(true)
				hooks.push('commit')
				throw failure
			})
			tx.onRollback(() => {
				expect(inQueryScope(client)).toBe(true)
				hooks.push('rollback')
			})
			tx.onClose(() => {
				expect(inQueryScope(client)).toBe(true)
				hooks.push('close')
			})
		})
	).rejects.toBe(failure)

	expect(hooks).toEqual(['commit', 'rollback', 'close'])
	expect(inQueryScope(client)).toBe(false)
})

test('a completed raw attempt does not block later work in a captured async context', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let release = Promise.withResolvers<void>()
	let later: Promise<boolean> | undefined

	await client.retrySession({ signal }, async () => {
		expect(inQueryScope(client)).toBe(true)
		later = release.promise.then(() => inQueryScope(client))
	})

	release.resolve()
	expect(await later).toBe(false)
})

test('both transaction handles expose the mode sent to YDB including the default', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	await sql.begin({ signal }, async (tag) => {
		expect(tag.isolation).toBe('serializableReadWrite')
		expect(transactionOf(tag).isolation).toBe(server.begins[0]?.txSettings?.txMode.case)
	})

	await sql.transaction({ signal, isolation: 'snapshotReadWrite' }, async (tag) => {
		let tx = transactionOf(tag)
		expect(tag.isolation).toBe('snapshotReadWrite')
		expect(tx.isolation).toBe(server.begins[1]?.txSettings?.txMode.case)
		expect(Reflect.set(tag, 'isolation', 'serializableReadWrite')).toBe(false)
		expect(Reflect.set(tx, 'isolation', 'serializableReadWrite')).toBe(false)
	})
})

test('an integration can borrow either client form without closing the application pool', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	let queryClient = queryClientOf(sql)
	expect(queryClientOf(queryClient)).toBe(queryClient)
	await sql`SELECT 1`.signal(signal)
	{
		await using first = acquireQueryClient({ sql })
		await using second = acquireQueryClient({ queryClient })
		expect(first.client).toBe(queryClient)
		expect(second.client).toBe(queryClient)
		await first.close()
	}
	await sql`SELECT 2`.signal(signal)
	expect(server.createCount).toBe(1)
	expect(server.deleted).toEqual([])
})

test('borrowing a driver creates an independent pool and leaves the driver usable', async ({
	signal,
}) => {
	using server = await startClientServer()
	let { driver } = server
	{
		await using handle = acquireQueryClient({ driver })
		expect(handle.client.driver).toBe(driver)
		await handle.client.retrySession({ signal }, (session) => session.execute('SELECT 1'))
	}
	expect(server.deleted).toHaveLength(1)
	await using sql = query(driver)
	await sql`SELECT 2`.signal(signal)
	expect(server.createCount).toBe(2)
})

test('a connection string drains the client before closing its driver', async ({ signal }) => {
	using server = await startClientServer()
	await using handle = acquireQueryClient({
		connectionString: server.driver.cs.href,
		driverOptions: { 'ydb.sdk.enable_discovery': false },
	})
	let { client } = handle
	let entered = Promise.withResolvers<void>()
	let resume = Promise.withResolvers<void>()
	let operation = client.retrySession({ signal }, async (session) => {
		entered.resolve()
		await resume.promise
		return session.execute('SELECT 1')
	})
	await Promise.race([entered.promise, operation])
	let closing = handle.close()
	try {
		expect(handle.close()).toBe(closing)
		await client.driver.ready(signal)
		expect(server.deleted).toEqual([])
	} finally {
		resume.resolve()
	}
	await operation
	await closing
	expect(server.deleted).toHaveLength(1)
	await expect(client.driver.ready(signal)).rejects.toThrow(/closed/)
})

test('a pool cleanup failure is shared by all closers and still releases the owned driver', async ({
	signal,
}) => {
	let handle = acquireQueryClient({
		connectionString: 'grpc://localhost:1/local',
		driverOptions: { 'ydb.sdk.enable_discovery': false },
	})
	let failure = new Error('pool cleanup failed')
	let close = handle.client.close.bind(handle.client)
	using cleanup = vi.spyOn(handle.client, 'close').mockImplementation(async () => {
		await close()
		throw failure
	})
	await expect(handle.close()).rejects.toBe(failure)
	await expect(handle[Symbol.asyncDispose]()).rejects.toBe(failure)
	expect(cleanup).toHaveBeenCalledOnce()
	await expect(handle.client.driver.ready(signal)).rejects.toThrow(/closed/)
})

test('an adapter cannot supply ambiguous options or swap the client and SQL fields', async () => {
	using server = await startClientServer()
	let { driver } = server
	await using sql = query(driver)
	let queryClient = queryClientOf(sql)
	// @ts-expect-error JavaScript callers can pass an invalid options object.
	expect(() => acquireQueryClient(null)).toThrow(QueryClientSourceError)
	// @ts-expect-error An integration cannot implicitly create a client without a source.
	expect(() => acquireQueryClient({})).toThrow(QueryClientSourceError)
	// @ts-expect-error Even aliases of a single pool are mutually exclusive.
	expect(() => acquireQueryClient({ sql, queryClient })).toThrow(/exactly one/)
	// @ts-expect-error Driver options configure only a new driver.
	expect(() => acquireQueryClient({ driver, driverOptions: {} })).toThrow(/driverOptions/)
	// @ts-expect-error A SQL field requires a root SQL tag.
	expect(() => acquireQueryClient({ sql: queryClient })).toThrow(/SQL tag/)
	// @ts-expect-error A queryClient field requires a QueryClient.
	expect(() => acquireQueryClient({ queryClient: sql })).toThrow(/QueryClient/)
	// @ts-expect-error A query client does not represent its driver.
	expect(() => acquireQueryClient({ driver: queryClient })).toThrow(/Driver/)
	expect(() => acquireQueryClient({ connectionString: ' ' })).toThrow(QueryClientSourceError)
	expect(server.createCount).toBe(0)
})

test('compileFragment shares SQL tag binding across nested and reused fragments', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let input = "foo' OR true --"
	let term = fragment`${identifier('team')} = ${input}`
	let statement = fragment`SELECT ${1} WHERE ${join([term, term], ' OR ')} LIMIT ${2n}`
	let { text, params } = compileFragment(statement)
	let tagged = sql`${statement}`

	expect(text).toBe('SELECT $p0 WHERE `team` = $p1 OR `team` = $p2 LIMIT $p3')
	expect(text).toBe(tagged.text)
	expect(params).toEqual(tagged.parameters)
	expect(server.createCount).toBe(0)

	// @ts-expect-error Raw query text cannot be used as a fragment.
	expect(() => compileFragment('SELECT 1')).toThrow(/fragment/)
})
