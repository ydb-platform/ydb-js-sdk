import { afterAll, beforeAll, expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { QueryClient as ExecutionClient } from '@ydbjs/query/client'
import { channel } from 'node:diagnostics_channel'
import { Document } from '@langchain/core/documents'
import { type RecordManagerInterface, index } from '@langchain/core/indexing'
import { FakeEmbeddings, SyntheticEmbeddings } from '@langchain/core/utils/testing'
import { YDBSearchStrategy, YDBVectorStore } from '../src/index.ts'

const CONNECTION_STRING = inject('connectionString')
const TABLE = `langchain_int_test_${Date.now()}`
const embeddings = new FakeEmbeddings()

let driver: Driver

beforeAll(async () => {
	driver = new Driver(CONNECTION_STRING)
	await driver.ready()
})

afterAll(async () => {
	try {
		const store = YDBVectorStore.fromExistingTable(embeddings, { driver, table: TABLE })
		await store.drop()
	} catch {
		// table may not exist if an earlier test already dropped it
	}
	driver.close()
})

function makeStore(overrides: Record<string, unknown> = {}) {
	return new YDBVectorStore(embeddings, { driver, table: TABLE, ...overrides })
}

// ── basic CRUD ───────────────────────────────────────────────────────

test('fromTexts creates store, inserts, and searches', async () => {
	const store = await YDBVectorStore.fromTexts(
		['cat sat on mat', 'dog ran in park', 'fish swam in sea'],
		[{ animal: 'cat' }, { animal: 'dog' }, { animal: 'fish' }],
		embeddings,
		{ driver, table: TABLE, dropExistingTable: true }
	)

	const results = await store.similaritySearch('cat', 2)
	expect(results.length).toBe(2)
	expect(results[0].pageContent).toBeDefined()
})

test('fromDocuments inserts and retrieves document content', async () => {
	const docs = [
		new Document({ pageContent: 'doc A', metadata: { n: 1 } }),
		new Document({ pageContent: 'doc B', metadata: { n: 2 } }),
	]
	const store = await YDBVectorStore.fromDocuments(docs, embeddings, {
		driver,
		table: TABLE,
		dropExistingTable: true,
	})

	const results = await store.similaritySearch('anything', 2)
	expect(results).toHaveLength(2)
	const contents = results.map((r) => r.pageContent)
	expect(contents).toContain('doc A')
	expect(contents).toContain('doc B')
})

test('addDocuments returns IDs and results carry score and metadata', async () => {
	const store = makeStore({ dropExistingTable: true })

	const docs = [
		new Document({
			pageContent: 'LangChain is a framework for LLM apps',
			metadata: { source: 'docs', lang: 'en' },
		}),
		new Document({
			pageContent: 'YDB is a distributed database',
			metadata: { source: 'docs', lang: 'en' },
		}),
		new Document({
			pageContent: 'TypeScript is a typed superset of JavaScript',
			metadata: { source: 'wiki', lang: 'en' },
		}),
	]

	const ids = await store.addDocuments(docs)
	expect(ids).toHaveLength(3)

	const results = await store.similaritySearchWithScore('database', 2)
	expect(results).toHaveLength(2)

	const [topDoc, topScore] = results[0]
	expect(topDoc.pageContent).toBeDefined()
	expect(typeof topScore).toBe('number')
	expect(topDoc.metadata).toHaveProperty('source')
	expect(topDoc.id).toBeDefined()
})

test('explicit document ID is preserved', async () => {
	const store = makeStore({ dropExistingTable: true })

	const ids = await store.addDocuments([
		new Document({ pageContent: 'with explicit id', metadata: {}, id: 'my-custom-id' }),
		new Document({ pageContent: 'without explicit id', metadata: {} }),
	])

	expect(ids[0]).toBe('my-custom-id')
	expect(ids[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)

	const results = await store.similaritySearch('anything', 10)
	const result = results.find((r) => r.id === 'my-custom-id')
	expect(result).toBeDefined()
	expect(result!.pageContent).toBe('with explicit id')
})

test('UPSERT replaces existing document on same ID', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'original content', metadata: {}, id: 'upsert-id' }),
	])
	await store.addDocuments([
		new Document({ pageContent: 'updated content', metadata: {}, id: 'upsert-id' }),
	])

	const results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(1)
	expect(results[0].pageContent).toBe('updated content')
})

test('splits large batch insert into chunks of 32', async () => {
	const store = makeStore({ dropExistingTable: true })

	const docs = Array.from(
		{ length: 35 },
		(_, i) => new Document({ pageContent: `document ${i}`, metadata: { i } })
	)

	const ids = await store.addDocuments(docs)
	expect(ids).toHaveLength(35)

	const results = await store.similaritySearch('document', 35)
	expect(results).toHaveLength(35)
})

test('searches by raw embedding vector', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'alpha', metadata: {} }),
		new Document({ pageContent: 'beta', metadata: {} }),
	])

	const queryVector = [0.1, 0.2, 0.3, 0.4]
	const results = await store.similaritySearchVectorWithScore(queryVector, 2)
	expect(results).toHaveLength(2)
	expect(results[0][0]).toBeInstanceOf(Document)
	expect(typeof results[0][1]).toBe('number')
})

// ── metadata filter ───────────────────────────────────────────────────

test('metadata filter returns only matching documents', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'wiki 1', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki 2', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki 3', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'docs 1', metadata: { source: 'docs' } }),
		new Document({ pageContent: 'docs 2', metadata: { source: 'docs' } }),
	])

	const wikiResults = await store.similaritySearch('anything', 10, { source: 'wiki' })
	expect(wikiResults).toHaveLength(3)
	expect(wikiResults.every((r) => r.metadata.source === 'wiki')).toBe(true)

	const docsResults = await store.similaritySearch('anything', 10, { source: 'docs' })
	expect(docsResults).toHaveLength(2)
	expect(docsResults.every((r) => r.metadata.source === 'docs')).toBe(true)
})

test('multi-key metadata filter narrows results to all matching keys', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'wiki en', metadata: { source: 'wiki', lang: 'en' } }),
		new Document({ pageContent: 'wiki fr', metadata: { source: 'wiki', lang: 'fr' } }),
		new Document({ pageContent: 'docs en', metadata: { source: 'docs', lang: 'en' } }),
	])

	const results = await store.similaritySearch('anything', 10, { source: 'wiki', lang: 'en' })
	expect(results).toHaveLength(1)
	expect(results[0].pageContent).toBe('wiki en')
})

test('metadata filter with no matches returns empty array', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'some doc', metadata: { source: 'wiki' } }),
	])

	const results = await store.similaritySearch('anything', 10, { source: 'nonexistent' })
	expect(results).toHaveLength(0)
})

// ── delete ────────────────────────────────────────────────────────────

test('delete by IDs removes specific documents', async () => {
	const store = makeStore({ dropExistingTable: true })

	const ids = await store.addDocuments([
		new Document({ pageContent: 'keep me', metadata: {} }),
		new Document({ pageContent: 'delete me', metadata: {} }),
		new Document({ pageContent: 'keep me too', metadata: {} }),
	])

	await store.delete({ ids: [ids[1]] })

	const results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(2)

	const contents = results.map((r) => r.pageContent)
	expect(contents).not.toContain('delete me')
	expect(contents).toContain('keep me')
	expect(contents).toContain('keep me too')
})

test('delete all clears the table', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'one', metadata: {} }),
		new Document({ pageContent: 'two', metadata: {} }),
	])

	await store.delete({ deleteAll: true })

	const results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(0)
})

// ── metadata round-trip ───────────────────────────────────────────────

test('metadata types survive JSON round-trip', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({
			pageContent: 'round-trip',
			metadata: { str: 'hello', num: 42, flag: true, nested: { x: 1 } },
		}),
	])

	const results = await store.similaritySearch('anything', 1)
	expect(results).toHaveLength(1)
	expect(results[0].metadata).toEqual({ str: 'hello', num: 42, flag: true, nested: { x: 1 } })
})

// ── auxiliary methods ─────────────────────────────────────────────────

test('fromExistingTable connects without CREATE TABLE', async () => {
	const store1 = makeStore({ dropExistingTable: true })
	await store1.addDocuments([
		new Document({ pageContent: 'persisted', metadata: { key: 'val' } }),
	])

	const store2 = YDBVectorStore.fromExistingTable(embeddings, { driver, table: TABLE })
	const results = await store2.similaritySearch('persisted', 1)
	expect(results).toHaveLength(1)
	expect(results[0].pageContent).toBe('persisted')
	expect(results[0].metadata).toEqual({ key: 'val' })
})

test('custom column map stores and retrieves documents', async () => {
	const customTable = `${TABLE}_custom`
	const store = new YDBVectorStore(embeddings, {
		driver,
		table: customTable,
		dropExistingTable: true,
		columnMap: {
			id: 'doc_id',
			document: 'doc_text',
			embedding: 'doc_vec',
			metadata: 'doc_meta',
		},
	})

	await store.addDocuments([new Document({ pageContent: 'custom columns', metadata: { x: 1 } })])

	const results = await store.similaritySearch('custom', 1)
	expect(results).toHaveLength(1)
	expect(results[0].pageContent).toBe('custom columns')
	expect(results[0].metadata).toEqual({ x: 1 })

	await store.drop()
})

test('drop removes the table', async () => {
	const tmpTable = `${TABLE}_drop`
	const store = new YDBVectorStore(embeddings, { driver, table: tmpTable })

	await store.addDocuments([new Document({ pageContent: 'bye', metadata: {} })])
	await store.drop()

	const store2 = new YDBVectorStore(embeddings, { driver, table: tmpTable })
	const ids = await store2.addDocuments([
		new Document({ pageContent: 'hello again', metadata: {} }),
	])
	expect(ids).toHaveLength(1)

	await store2.drop()
})

// ── search strategies ─────────────────────────────────────────────────

test('CosineSimilarity returns highest score first (DESC)', async () => {
	// SyntheticEmbeddings produces content-based vectors, so semantically
	// similar texts get closer vectors — unlike FakeEmbeddings which is fixed.
	const synth = new SyntheticEmbeddings({ vectorSize: 4 })
	const store = new YDBVectorStore(synth, {
		driver,
		table: TABLE,
		dropExistingTable: true,
		strategy: YDBSearchStrategy.CosineSimilarity,
	})

	await store.addDocuments([
		new Document({ pageContent: 'cat', metadata: {} }),
		new Document({ pageContent: 'xyz', metadata: {} }),
	])

	const results = await store.similaritySearchWithScore('cat', 2)
	expect(results).toHaveLength(2)
	// Similarity: higher = better → descending
	expect(results[0][1]).toBeGreaterThanOrEqual(results[1][1])
	expect(results[0][0].pageContent).toBe('cat')
})

test('CosineDistance returns lowest score first (ASC)', async () => {
	const synth = new SyntheticEmbeddings({ vectorSize: 4 })
	const store = new YDBVectorStore(synth, {
		driver,
		table: TABLE,
		dropExistingTable: true,
		strategy: YDBSearchStrategy.CosineDistance,
	})

	await store.addDocuments([
		new Document({ pageContent: 'cat', metadata: {} }),
		new Document({ pageContent: 'xyz', metadata: {} }),
	])

	const results = await store.similaritySearchWithScore('cat', 2)
	expect(results).toHaveLength(2)
	// Distance: lower = better → ascending
	expect(results[0][1]).toBeLessThanOrEqual(results[1][1])
	expect(results[0][0].pageContent).toBe('cat')
})

// ── connectionString mode ─────────────────────────────────────────────

test('connectionString mode creates driver internally and close() releases it', async () => {
	const connTable = `${TABLE}_connstr`
	const store = new YDBVectorStore(embeddings, {
		connectionString: CONNECTION_STRING,
		table: connTable,
	})

	const ids = await store.addDocuments([
		new Document({ pageContent: 'via connection string', metadata: {} }),
	])
	expect(ids).toHaveLength(1)

	const results = await store.similaritySearch('anything', 1)
	expect(results[0].pageContent).toBe('via connection string')

	await store.drop()
	await store.close()
})

// ── vector index ──────────────────────────────────────────────────────

test('createVectorIndex builds index and search uses it', async () => {
	const indexTable = `${TABLE}_index`
	const store = new YDBVectorStore(embeddings, {
		driver,
		table: indexTable,
		dropExistingTable: true,
		indexEnabled: true,
		indexName: 'test_vec_idx',
		indexVectorDimension: 4,
	})

	await store.addDocuments([
		new Document({ pageContent: 'indexed alpha', metadata: {} }),
		new Document({ pageContent: 'indexed beta', metadata: {} }),
		new Document({ pageContent: 'indexed gamma', metadata: {} }),
	])

	await store.createVectorIndex()

	const results = await store.similaritySearch('indexed', 3)
	expect(results).toHaveLength(3)
	expect(results[0].pageContent).toBeDefined()

	await store.drop()
})

test('createVectorIndex throws when indexEnabled is false', async () => {
	const store = makeStore({ indexEnabled: false })
	await expect(store.createVectorIndex()).rejects.toThrow('indexEnabled is false')
})

test('search with filter and indexEnabled throws', async () => {
	const store = makeStore({
		dropExistingTable: true,
		indexEnabled: true,
		indexVectorDimension: 4,
	})

	await store.addDocuments([new Document({ pageContent: 'test', metadata: { k: 'v' } })])

	await expect(
		store.similaritySearchVectorWithScore([0.1, 0.2, 0.3, 0.4], 1, { k: 'v' })
	).rejects.toThrow('Cannot use metadata filter with vector index enabled')

	await store.drop()
})

// ── concurrency, lifecycle, escaping ──────────────────────────────────

test('serializes concurrent first writes through a single CREATE TABLE', async () => {
	const store = makeStore({ dropExistingTable: true })

	// Five parallel adds — without memoised init they race on CREATE TABLE
	// and (with dropExistingTable) on DROP, risking lost rows.
	await Promise.all(
		Array.from({ length: 5 }, (_, i) =>
			store.addDocuments([new Document({ pageContent: `parallel ${i}`, metadata: { i } })])
		)
	)

	const results = await store.similaritySearch('parallel', 10)
	expect(results).toHaveLength(5)
})

test('recreates the table after drop without re-dropping new data', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([new Document({ pageContent: 'first', metadata: {} })])
	await store.drop()
	await store.addDocuments([new Document({ pageContent: 'second', metadata: {} })])

	const results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(1)
	expect(results[0].pageContent).toBe('second')
})

test('close releases the session pool and refuses further ops', async () => {
	const tmpTable = `${TABLE}_close`
	const store = new YDBVectorStore(embeddings, {
		connectionString: CONNECTION_STRING,
		table: tmpTable,
	})

	await store.addDocuments([new Document({ pageContent: 'pre-close', metadata: {} })])
	await store.close()

	await expect(
		store.addDocuments([new Document({ pageContent: 'post-close', metadata: {} })])
	).rejects.toThrow(/closed|pool/i)
})

test('filter value containing a single quote round-trips correctly', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'tricky', metadata: { name: "O'Reilly" } }),
		new Document({ pageContent: 'plain', metadata: { name: 'Smith' } }),
	])

	const results = await store.similaritySearch('anything', 10, { name: "O'Reilly" })
	expect(results).toHaveLength(1)
	expect(results[0].metadata.name).toBe("O'Reilly")
})

test('construction throws when indexEnabled is true and indexVectorDimension is missing', () => {
	expect(() => makeStore({ indexEnabled: true })).toThrow(
		/indexVectorDimension must be a positive/
	)
})

// ── retriever ─────────────────────────────────────────────────────────

test('asRetriever().invoke() returns Document instances', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'cats like milk', metadata: { kind: 'animal' } }),
		new Document({ pageContent: 'dogs chase balls', metadata: { kind: 'animal' } }),
		new Document({ pageContent: 'compilers parse tokens', metadata: { kind: 'tech' } }),
	])

	const retriever = store.asRetriever()
	const results = await retriever.invoke('cat animal')

	expect(results.length).toBeGreaterThan(0)
	expect(results[0]).toBeInstanceOf(Document)
	expect(results[0].pageContent).toBeDefined()
})

test('asRetriever(k) limits the number of returned documents', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments(
		Array.from(
			{ length: 5 },
			(_, i) => new Document({ pageContent: `document ${i}`, metadata: { i } })
		)
	)

	const retriever = store.asRetriever(2)
	const results = await retriever.invoke('document')

	expect(results).toHaveLength(2)
})

test('asRetriever with filter returns only matching documents', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'wiki article one', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki article two', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'api reference', metadata: { source: 'api' } }),
	])

	const retriever = store.asRetriever({ filter: { source: 'wiki' } })
	const results = await retriever.invoke('anything')

	expect(results).toHaveLength(2)
	expect(results.every((r) => r.metadata.source === 'wiki')).toBe(true)
})

test('asRetriever with explicit searchType similarity works', async () => {
	const store = makeStore({ dropExistingTable: true })

	await store.addDocuments([
		new Document({ pageContent: 'alpha', metadata: {} }),
		new Document({ pageContent: 'beta', metadata: {} }),
		new Document({ pageContent: 'gamma', metadata: {} }),
	])

	const retriever = store.asRetriever({ searchType: 'similarity', k: 2 })
	const results = await retriever.invoke('alpha')

	expect(results).toHaveLength(2)
	expect(results[0]).toBeInstanceOf(Document)
})

test('LangChain indexing preserves record IDs and removes stale vectors during cleanup', async () => {
	await using store = makeStore({
		dropExistingTable: true,
	})
	let clock = 0
	let records = new Map<string, number>()
	// Only the record manager uses memory; indexing, vector writes and deletion use real YDB.
	let recordManager: RecordManagerInterface = {
		async createSchema() {},
		async getTime() {
			return ++clock
		},
		async update(keys, { timeAtLeast }) {
			clock = Math.max(clock, timeAtLeast ?? clock)
			for (let key of keys) {
				records.set(key, clock)
			}
		},
		async exists(keys) {
			return keys.map((key) => {
				return records.has(key)
			})
		},
		async listKeys({ before = Infinity, limit = Infinity }) {
			return [...records]
				.filter(([, timestamp]) => {
					return timestamp < before
				})
				.map(([key]) => {
					return key
				})
				.slice(0, limit)
		},
		async deleteKeys(keys) {
			for (let key of keys) {
				records.delete(key)
			}
		},
	}
	let docs = [
		new Document({ pageContent: 'retained document', metadata: { source: 'a' } }),
		new Document({ pageContent: 'stale document', metadata: { source: 'b' } }),
	]

	let initial = await index({
		docsSource: docs,
		recordManager,
		vectorStore: store,
		options: { cleanup: 'full' },
	})
	expect(initial).toEqual({ numAdded: 2, numDeleted: 0, numUpdated: 0, numSkipped: 0 })
	let inserted = await store.similaritySearch('document', 10)
	expect(
		inserted
			.map((doc) => {
				return doc.id
			})
			.sort()
	).toEqual([...records.keys()].sort())

	let refreshed = await index({
		docsSource: [docs[0]!],
		recordManager,
		vectorStore: store,
		options: { cleanup: 'full' },
	})
	expect(refreshed).toEqual({ numAdded: 0, numDeleted: 1, numUpdated: 0, numSkipped: 1 })
	let remaining = await store.similaritySearch('document', 10)
	expect(remaining).toHaveLength(1)
	expect(remaining[0]!.pageContent).toBe('retained document')
	expect(
		remaining.map((doc) => {
			return doc.id
		})
	).toEqual([...records.keys()])
})

test('uses explicit vector IDs ahead of Document.id across batches', async () => {
	await using store = makeStore({ dropExistingTable: true, batchSize: 1 })
	let documents = [
		new Document({ id: 'embedded', pageContent: 'first' }),
		new Document({ pageContent: 'second' }),
	]
	let ids = ['one', 'two']
	let vectors = await embeddings.embedDocuments(documents.map((doc) => doc.pageContent))
	let write = store.addVectors(vectors, documents, { ids })
	ids[0] = 'changed-after-dispatch'
	expect(await write).toEqual(['one', 'two'])
	expect(documents.map((doc) => doc.id)).toEqual(['embedded', undefined])
	let rows = await store.similaritySearch('anything', 10)
	expect(rows.map((doc) => doc.id).sort()).toEqual(['one', 'two'])
})

test('uses the application query pool and leaves it usable after disposal', async ({ signal }) => {
	let poolOpens = 0
	let poolCloses = 0
	let opened = channel('ydb:query.session.pool.opened')
	let closed = channel('ydb:query.session.pool.closed')
	let onOpen = () => {
		poolOpens++
	}
	let onClose = () => {
		poolCloses++
	}
	opened.subscribe(onOpen)
	closed.subscribe(onClose)
	try {
		await using client = new ExecutionClient(driver)
		let sql = query(client)
		let table = TABLE + '_borrow'
		let store = new YDBVectorStore(embeddings, { sql, table })
		try {
			await store.addDocuments(
				[new Document({ pageContent: 'shared tag', metadata: { origin: 'test' } })],
				{ ids: ['shared-id'] }
			)
			let found = await store.similaritySearch('anything', 1, { origin: 'test' })
			expect(found.map((doc) => doc.id)).toEqual(['shared-id'])
			await using second = YDBVectorStore.fromExistingTable(embeddings, { sql, table })
			await second.delete({ ids: ['shared-id'] })
			expect(await store.similaritySearch('anything', 1)).toEqual([])
			await store.drop()
		} finally {
			await store.close()
		}
		expect(poolOpens).toBe(1)
		expect(poolCloses).toBe(0)
		expect(client.closed).toBe(false)
		let result = await client.retrySession({ signal }, (session) =>
			session.execute('SELECT 1 AS n')
		)
		expect(result.resultSets[0]?.rows).toEqual([{ n: 1 }])
	} finally {
		opened.unsubscribe(onOpen)
		closed.unsubscribe(onClose)
	}
	expect(poolCloses).toBe(1)
})
