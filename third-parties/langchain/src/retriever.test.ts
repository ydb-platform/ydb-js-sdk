import { create } from '@bufbuild/protobuf'
import { expect, test, vi } from 'vitest'

import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { QueryClient, query } from '@ydbjs/query'
import { Double, Json, Utf8 } from '@ydbjs/value/primitive'

import { mockTables } from '../../../packages/search/src/table.fixtures.ts'
import { startClientServer, statusPart } from '../../../packages/query/src/client.fixtures.ts'
import { YDBVectorStoreConfigError } from './errors.ts'
import { YDBRetriever } from './retriever.ts'

let table = 'guides'

test('a read-only retriever binds its fixed filter outside LangChain constructor fields', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.SUCCESS)
		},
	})

	mockTables(server)
	let events: string[] = []
	let filter = { tenant: 'viewer' }

	await using retriever = new YDBRetriever({
		connectionString: server.driver.cs.href,
		driverOptions: { 'ydb.sdk.enable_discovery': false },
		table,
		mode: 'fulltext',
		filter,
		callbacks: [
			{
				handleRetrieverStart() {
					events.push('start')
				},
				handleRetrieverEnd() {
					events.push('end')
				},
			},
		],
	})

	filter.tenant = 'admin'
	await retriever.invoke('backup', { signal, configurable: { filter: { tenant: 'admin' } } })
	await retriever.close()

	expect(events).toEqual(['start', 'end'])
	expect(server.executions).toHaveLength(1)
	expect(server.deleted).toHaveLength(1)

	let [request] = server.executions
	expect(request!.query.value).toMatchObject({
		text: expect.stringMatching(/^SELECT .*FulltextScore/m),
	})
	let inputs = Object.values(request!.parameters).map((item) => item.value?.value.value)

	expect(inputs).toContain('viewer')
	expect(inputs.filter((value) => value === 'backup')).toHaveLength(1)
	expect(retriever.lc_kwargs).not.toHaveProperty('connectionString')
	expect(retriever.lc_kwargs).not.toHaveProperty('filter')
})

test('one malformed stored document rejects the entire retrieval', async ({ signal }) => {
	// Simulate a table populated outside the adapter, with an empty ID in the second row.
	using server = await startClientServer({
		async *executeQuery() {
			let columns = {
				id: new Utf8('valid'),
				score: new Double(1),
				document: new Utf8('Backup'),
				metadata: new Json('{}'),
			}
			let tail = [
				columns.score.encode(),
				columns.document.encode(),
				columns.metadata.encode(),
			]

			yield create(ExecuteQueryResponsePartSchema, {
				status: Status.SUCCESS,
				resultSet: {
					columns: Object.entries(columns).map(([name, value]) => ({
						name,
						type: value.type.encode(),
					})),
					rows: [
						{ items: [columns.id.encode(), ...tail] },
						{ items: [new Utf8('').encode(), ...tail] },
					],
				},
			})
		},
	})

	mockTables(server)
	await using reader = new YDBRetriever({ driver: server.driver, table, mode: 'fulltext' })
	await expect(reader.invoke('backup', { signal })).rejects.toThrow(/invalid LangChain document/i)
})

test('incompatible modes and unrecognized options fail before constructing a driver', () => {
	let source = { connectionString: 'not an endpoint', table }
	let embeddings = { embedQuery: async () => [1, 0] }

	expect(() => {
		// @ts-expect-error Hybrid retrieval needs an embedding provider.
		return new YDBRetriever({ ...source, mode: 'hybrid' })
	}).toThrow(YDBVectorStoreConfigError)

	expect(() => {
		// @ts-expect-error ANN cannot silently drop a metadata filter.
		return new YDBRetriever({ ...source, mode: 'ann', embeddings, filter: { tenant: 'a' } })
	}).toThrow(/filter/)

	expect(() => {
		// @ts-expect-error A hybrid request cannot accept a pre-filter.
		return new YDBRetriever({ ...source, mode: 'hybrid', embeddings, filter: { tenant: 'a' } })
	}).toThrow(/filter/)

	expect(() => {
		// @ts-expect-error BM25 takes no embedding provider.
		return new YDBRetriever({ ...source, mode: 'fulltext', embeddings })
	}).toThrow(/embeddings/)

	expect(() => {
		// @ts-expect-error A standalone retriever must never initialize or drop a table.
		return new YDBRetriever({ ...source, mode: 'fulltext', dropExistingTable: true })
	}).toThrow(/dropExistingTable/)

	expect(() => new YDBRetriever({ ...source, mode: 'knn', embeddings, k: 4097 })).toThrow(
		/k must/
	)
})

test('invalid input, cancellation and nested SQL callbacks reject before embedding', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let embeddings = { embedQuery: vi.fn(async () => [1, 0]) }
	await using retriever = new YDBRetriever({ sql, table, mode: 'knn', embeddings })

	await expect(retriever.invoke('   ')).rejects.toThrow(/Unicode/)
	// @ts-expect-error JavaScript callers can supply untrusted structured data.
	await expect(retriever.invoke({ text: 'backup', table: 'other' })).rejects.toThrow(/Unicode/)

	await expect(retriever.invoke('backup', { signal: AbortSignal.abort() })).rejects.toMatchObject(
		{ name: 'AbortError' }
	)

	await sql.do({ signal }, async () => {
		await expect(retriever.invoke('backup', { signal })).rejects.toThrow(/SQL callback/)
	})

	expect(embeddings.embedQuery).not.toHaveBeenCalled()
	expect(server.executions).toHaveLength(0)
})

test('close drains accepted queries without waiting for a cancelled embedding provider', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.SUCCESS)
		},
	})

	mockTables(server)
	await using queryClient = new QueryClient(server.driver)

	let entered = Promise.withResolvers<void>()
	let release = Promise.withResolvers<number[]>()
	let controller = new AbortController()

	let embeddings = {
		async embedQuery(text: string) {
			if (text === 'first') {
				entered.resolve()
				return new Promise<number[]>(() => {})
			}

			return release.promise
		},
	}

	await using retriever = new YDBRetriever({ queryClient, table, mode: 'knn', embeddings })

	let first = retriever.invoke('first', { signal: controller.signal })
	await Promise.race([entered.promise, first])

	let second = retriever.invoke('second', { signal })
	let closing = retriever.close()

	try {
		controller.abort()
		await expect(first).rejects.toMatchObject({ name: 'AbortError' })
		await expect(retriever.invoke('third')).rejects.toThrow(/closed/)
		expect(retriever.close()).toBe(closing)
	} finally {
		release.resolve([1, 0])
	}

	await closing
	expect(server.executions).toHaveLength(1)
	expect(await second).toEqual([])
	expect(queryClient.closed).toBe(false)
})

test('a LangChain timeout interrupts embedding before a query reaches YDB', async ({ signal }) => {
	using server = await startClientServer()

	await using reader = new YDBRetriever({
		driver: server.driver,
		table,
		mode: 'knn',
		embeddings: { embedQuery: () => new Promise<number[]>(() => {}) },
	})

	await expect(reader.invoke('backup', { signal, timeout: 10 })).rejects.toMatchObject({
		name: 'TimeoutError',
	})
	expect(server.createCount).toBe(0)
})

test('a Runnable pipeline distinguishes empty results from search failures', async ({ signal }) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.SUCCESS)
		},
	})

	mockTables(server)
	let failure = new Error('retrieval unavailable')
	let errors: unknown[] = []
	let embeddings = {
		async embedQuery(text: string) {
			if (text === 'bad') {
				throw failure
			}

			return [1, 0]
		},
	}

	await using retriever = new YDBRetriever({
		driver: server.driver,
		table,
		mode: 'knn',
		embeddings,
		callbacks: [
			{
				handleRetrieverError: (error) => {
					errors.push(error)
				},
			},
		],
	})

	let count = retriever.pipe((docs) => docs.length)

	expect(await count.invoke('empty', { signal })).toBe(0)
	await expect(count.invoke('bad', { signal })).rejects.toBe(failure)
	expect(errors).toEqual([failure])
})
