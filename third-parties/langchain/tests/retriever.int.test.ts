import { randomUUID } from 'node:crypto'

import { Document } from '@langchain/core/documents'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Json, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test, vi } from 'vitest'

import { YDBRetriever, YDBVectorStore } from '../src/index.ts'

function tableName() {
	return 'lc_retriever_' + randomUUID().replaceAll('-', '')
}

function tablePaths(driver: Driver) {
	let table = 'langchain/' + tableName()
	let absolute = driver.database.replace(/\/$/, '') + '/' + table

	return { table, absolute }
}

test('absolute and relative table paths share the same documents, filter and KNN order', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let { table, absolute } = tablePaths(driver)

	let embeddings = {
		embedQuery: async () => [1, 0],
		embedDocuments: async () => [
			[1, 0],
			[1, 1],
			[1, 0.1],
		],
	}

	await using store = new YDBVectorStore(embeddings, { sql, table })

	try {
		await store.addDocuments(
			[
				{ id: 'a', pageContent: 'Backup', metadata: { language: 'en' } },
				{ id: 'b', pageContent: 'Recovery', metadata: { language: 'en' } },
				{ id: 'c', pageContent: 'Sauvegarde', metadata: { language: 'fr' } },
			],
			{ signal }
		)

		let filter = { language: 'en' }
		let retriever = store.asRetriever({ k: 2, filter })
		let events: string[] = []

		{
			await using reader = new YDBRetriever({
				sql,
				table: absolute,
				mode: 'knn',
				embeddings,
				k: 2,
				filter,
			})

			let results = await reader.invoke('backup', {
				signal,
				configurable: { filter: { language: 'fr' } },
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

			expect(events).toEqual(['start', 'end'])
			expect(results.map((doc) => doc.id)).toEqual(['a', 'b'])
			expect(results[0]).toBeInstanceOf(Document)
			expect(results[0]!.pageContent).toBe('Backup')
			expect(results[0]!.metadata).toEqual({ language: 'en' })
		}

		await using writer = YDBVectorStore.fromExistingTable(embeddings, {
			driver,
			table: absolute,
		})
		await writer.delete({ ids: ['a'], signal })

		let remaining = await retriever.invoke('backup', { signal })
		expect(remaining.map((doc) => doc.id)).toEqual(['b'])
	} finally {
		await store.drop({ signal: AbortSignal.timeout(15_000) })
	}
})

test('an external nullable table supports mapped columns without asserting a model', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let table = tableName()
	let name = sql.identifier(table)
	let columnMap = { id: 'key_id', document: 'body', metadata: 'attrs', embedding: 'vec' }
	let embeddings = {
		embedQuery: async () => [1, 0],
		embedDocuments: async () => [
			[1, 0],
			[1, 1],
		],
	}

	await sql`CREATE TABLE ${name} (
		key_id Utf8, body Utf8, attrs Json, vec String, PRIMARY KEY (key_id)
	)`.signal(signal)

	try {
		await using store = YDBVectorStore.fromExistingTable(embeddings, { sql, table, columnMap })

		await store.addDocuments(
			[
				{ id: 'a', pageContent: 'Backup', metadata: { source: 'manual' } },
				{ id: 'b', pageContent: 'Restore', metadata: { source: 'faq' } },
			],
			{ signal }
		)

		await using reader = new YDBRetriever({
			sql,
			table,
			columnMap,
			embeddings,
			mode: 'knn',
			filter: { source: 'faq' },
		})

		expect(await reader.invoke('backup', { signal })).toMatchObject([
			{ id: 'b', pageContent: 'Restore', metadata: { source: 'faq' } },
		])

		await using bound = new YDBRetriever({
			sql,
			table,
			columnMap,
			embeddings,
			embeddingModel: 'manuals-v1',
			mode: 'knn',
		})

		await expect(bound.invoke('backup', { signal })).rejects.toThrow(/model.*attribute/i)

		await store.delete({ ids: ['b'], signal })

		expect(await reader.invoke('backup', { signal })).toEqual([])
		expect(await sql`SELECT key_id FROM ${name}`.signal(signal)).toEqual([[{ key_id: 'a' }]])
	} finally {
		await sql`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(15_000))
	}
})

test('LangChain reads SQL NULL and JSON null metadata as empty objects without changing the table', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let table = tableName()
	let name = sql.identifier(table)
	let columnMap = { metadata: 'attrs' }
	let embeddings = {
		embedQuery: async () => [1, 0],
		embedDocuments: async () => [[1, 0]],
	}

	await sql`CREATE TABLE ${name} (
		id Utf8, document Utf8, attrs Json, embedding String, PRIMARY KEY (id)
	)`.signal(signal)

	try {
		await sql`UPSERT INTO ${name} (id, document, attrs, embedding) VALUES
			('sql', 'backup', NULL, ${new Float32Vector([1, 0])}),
			('json', 'backup', ${new Json('null')}, ${new Float32Vector([1, 1])}),
			('object', 'backup', ${new Json('{"nested":null}')}, ${new Float32Vector([0, 1])})
		`.signal(signal)

		let source = { sql, table, columnMap }
		await using store = YDBVectorStore.fromExistingTable(embeddings, source)

		function expectMetadata(results: Document[]) {
			expect(results).toHaveLength(3)
			expect(Object.fromEntries(results.map((doc) => [doc.id, doc.metadata]))).toEqual({
				sql: {},
				json: {},
				object: { nested: null },
			})
		}

		expectMetadata(await store.similaritySearch('backup', 3))

		let mmr = store.asRetriever({ searchType: 'mmr', k: 3, searchKwargs: { fetchK: 3 } })
		expectMetadata(await mmr.invoke('backup', { signal }))

		if (process.env.YDB_SEARCH_HYBRID === '1') {
			await store.createFullTextIndex({ signal })

			await using reader = new YDBRetriever({ ...source, mode: 'fulltext', k: 3 })
			expectMetadata(await reader.invoke('backup', { signal }))

			await using indexed = YDBVectorStore.fromExistingTable(embeddings, {
				...source,
				indexEnabled: true,
				indexVectorDimension: 2,
				indexConfigLevels: 1,
				indexConfigClusters: 2,
				indexTreeSearchTopSize: 2,
			})

			await indexed.createVectorIndex({ signal })
			expectMetadata(await indexed.asRetriever({ k: 3 }).invoke('backup', { signal }))

			let hybrid = indexed.asRetriever({ searchType: 'hybrid', k: 3 })
			expectMetadata(await hybrid.invoke('backup', { signal }))
		}

		let [missing] = await sql`SELECT id FROM ${name} WHERE attrs IS NULL`.signal(signal)
		expect(missing).toEqual([{ id: 'sql' }])

		await sql`UPDATE ${name} SET attrs = ${new Json('[]')} WHERE id = 'sql'`.signal(signal)
		await expect(store.similaritySearch('backup', 3)).rejects.toThrow(
			/invalid LangChain document/i
		)
	} finally {
		await sql`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(15_000))
	}
})

test('stores provision required JSON metadata after a read and a drop', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let table = tableName()
	let embeddings = {
		embedQuery: async () => [1, 0],
		embedDocuments: async () => [[1, 0]],
	}
	await using store = new YDBVectorStore(embeddings, { sql, table })
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type() },
	})

	try {
		let doc = { id: 'one', pageContent: 'backup', metadata: {} }
		await store.addDocuments([doc], { signal })
		expect(await store.similaritySearch('backup', 1)).toMatchObject([doc])

		await store.drop({ signal })
		await store.addDocuments([doc], { signal })
		let { columns } = await rows.describe(signal)
		expect(columns).toContainEqual({ name: 'metadata', type: 'Json', nullable: false })
		expect(await store.similaritySearch('backup', 1)).toMatchObject([doc])
	} finally {
		await store.drop({ signal: AbortSignal.timeout(15_000) })
	}
})

test('LangChain MMR diversifies only the selected tenant’s candidates', async ({ signal }) => {
	let embeddings = {
		embedQuery: async () => [1, 0],
		embedDocuments: async () => [
			[1, 0],
			[1, 0.1],
			[0, 1],
			[-1, 0],
		],
	}

	await using store = new YDBVectorStore(embeddings, {
		connectionString: inject('connectionString'),
		table: tableName(),
	})

	try {
		await store.addDocuments(
			[
				{ id: 'a', pageContent: 'Backup', metadata: { tenant: 'docs' } },
				{ id: 'b', pageContent: 'Backup copy', metadata: { tenant: 'docs' } },
				{ id: 'c', pageContent: 'Recovery', metadata: { tenant: 'docs' } },
				{ id: 'd', pageContent: 'Other', metadata: { tenant: 'private' } },
			],
			{ signal }
		)

		let filter = { tenant: 'docs' }
		let nearest = store.asRetriever({ k: 2, filter })
		let diverse = store.asRetriever({
			searchType: 'mmr',
			k: 2,
			filter,
			searchKwargs: { fetchK: 4, lambda: 0.2 },
		})

		expect((await nearest.invoke('backup', { signal })).map((doc) => doc.id)).toEqual([
			'a',
			'b',
		])
		expect((await diverse.invoke('backup', { signal })).map((doc) => doc.id)).toEqual([
			'a',
			'c',
		])
	} finally {
		await store.drop({ signal: AbortSignal.timeout(15_000) })
	}
})

test.runIf(process.env.YDB_SEARCH_HYBRID === '1')(
	'one LangChain table supports BM25 without embeddings, ANN and hybrid retrieval',
	async ({ signal }) => {
		let connectionString = inject('connectionString')
		using driver = new Driver(connectionString)
		await using sql = query(driver)

		let { table, absolute } = tablePaths(driver)

		let embeddings = {
			embedQuery: vi.fn(async () => [1, 0]),
			embedDocuments: async () => [
				[1, 0.2],
				[1, 0],
				[0, 1],
				[0.1, 1],
			],
		}

		await using store = new YDBVectorStore(embeddings, {
			connectionString,
			table: absolute,
			indexEnabled: true,
			indexVectorDimension: 2,
			indexConfigLevels: 1,
			indexConfigClusters: 2,
			indexTreeSearchTopSize: 2,
		})

		try {
			await store.addDocuments(
				[
					{
						id: 'guide',
						pageContent: 'Recover from backup',
						metadata: { language: 'en' },
					},
					{
						id: 'snapshot',
						pageContent: 'Restore a snapshot',
						metadata: { language: 'en' },
					},
					{ id: 'metrics', pageContent: 'Collect metrics', metadata: { language: 'en' } },
					{
						id: 'translation',
						pageContent: 'Recover en français',
						metadata: { language: 'fr' },
					},
				],
				{ signal }
			)

			await store.createFullTextIndex({ signal })

			let filtered = store.asRetriever({
				searchType: 'fulltext',
				filter: { language: 'en' },
				k: 2,
			})

			let results = await filtered.invoke('recover', {
				signal,
				configurable: { filter: { language: 'fr' } },
			})

			expect(results.map((doc) => doc.id)).toEqual(['guide'])

			expect(embeddings.embedQuery).not.toHaveBeenCalled()

			await store.createVectorIndex({ signal })

			let hybrid = store.asRetriever({ searchType: 'hybrid', k: 2 })
			let fused = await hybrid.invoke('backup', { signal })

			expect(fused.map((doc) => doc.id)).toEqual(['guide', 'snapshot'])
			expect(fused[0]!.metadata).toEqual({ language: 'en' })

			let diverse = store.asRetriever({
				searchType: 'mmr',
				k: 2,
				searchKwargs: { fetchK: 4, lambda: 0.2 },
			})

			expect((await diverse.invoke('backup', { signal })).map((doc) => doc.id)).toEqual([
				'snapshot',
				'metrics',
			])

			await store.close()

			await using lexical = new YDBRetriever({
				connectionString,
				table,
				mode: 'fulltext',
				k: 2,
			})

			let text = await lexical.invoke('backup', { signal })

			expect(text.map((doc) => doc.id)).toEqual(['guide'])

			await using ann = new YDBRetriever({
				connectionString,
				table,
				mode: 'ann',
				embeddings,
				indexTreeSearchTopSize: 2,
				k: 1,
			})

			let nearest = await ann.invoke('backup', { signal })
			expect(nearest.map((doc) => doc.id)).toEqual(['snapshot'])

			await using reader = new YDBRetriever({
				connectionString,
				table,
				mode: 'hybrid',
				embeddings,
				indexTreeSearchTopSize: 2,
				k: 2,
			})

			let pipeline = reader.pipe((docs) => docs.map((doc) => doc.pageContent))
			expect(await pipeline.invoke('backup', { signal })).toEqual([
				'Recover from backup',
				'Restore a snapshot',
			])
		} finally {
			await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(
				AbortSignal.timeout(15_000)
			)
		}
	}
)
