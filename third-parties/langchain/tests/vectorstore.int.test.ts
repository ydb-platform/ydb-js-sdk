import { addAbortListener } from 'node:events'
import { afterAll, afterEach, beforeAll, expect, inject, test, vi } from 'vitest'
import { Driver } from '@ydbjs/core'
import { channel } from 'node:diagnostics_channel'
import { QueryClient, query } from '@ydbjs/query'
import { Document } from '@langchain/core/documents'
import { type RecordManagerInterface, index } from '@langchain/core/indexing'
import { FakeEmbeddings, SyntheticEmbeddings } from '@langchain/core/utils/testing'
import { YDBSearchStrategy, YDBVectorStore } from '../src/index.ts'

let CONNECTION_STRING = inject('connectionString')
let TABLE = 'langchain_int_test_' + crypto.randomUUID().replaceAll('-', '')
let embeddings = new FakeEmbeddings()

let driver: Driver
let queryClient: QueryClient

beforeAll(async () => {
	driver = new Driver(CONNECTION_STRING)
	await driver.ready()
	queryClient = new QueryClient(driver)
})

afterEach(async () => {
	let sql = query(queryClient)
	await sql`DROP TABLE IF EXISTS ${sql.identifier(TABLE)}`.signal(AbortSignal.timeout(15_000))
})

afterAll(async () => {
	await queryClient.close()
	driver.close()
})

function makeStore(overrides: Record<string, unknown> = {}) {
	return new YDBVectorStore(embeddings, { queryClient, table: TABLE, ...overrides })
}

// ── basic CRUD ───────────────────────────────────────────────────────

test('fromTexts creates store, inserts, and searches', async () => {
	await using store = await YDBVectorStore.fromTexts(
		['cat sat on mat', 'dog ran in park', 'fish swam in sea'],
		[{ animal: 'cat' }, { animal: 'dog' }, { animal: 'fish' }],
		embeddings,
		{ queryClient, table: TABLE }
	)

	let results = await store.similaritySearch('cat', 2)
	expect(results.length).toBe(2)
	expect(results[0]!.pageContent).toBeDefined()
})

test('fromDocuments inserts and retrieves document content', async () => {
	let docs = [
		new Document({ pageContent: 'doc A', metadata: { n: 1 } }),
		new Document({ pageContent: 'doc B', metadata: { n: 2 } }),
	]
	await using store = await YDBVectorStore.fromDocuments(docs, embeddings, {
		queryClient,
		table: TABLE,
	})

	let results = await store.similaritySearch('anything', 2)
	expect(results).toHaveLength(2)
	let contents = results.map((r) => r.pageContent)
	expect(contents).toContain('doc A')
	expect(contents).toContain('doc B')
})

test('addVectors captures the first batch before table setup', async (tc) => {
	await using store = makeStore()
	let coordinates = Float32Array.of(1, 0)
	let doc = new Document({ id: 'snapshot', pageContent: 'before', metadata: { revision: 1 } })
	let saving = store.addVectors([coordinates], [doc])
	coordinates.set([0, 1])
	doc.pageContent = 'after'
	doc.metadata.revision = 2
	await saving

	type Row = { document: string; metadata: { revision: number }; embedding: Uint8Array }
	let { resultSets } = await queryClient.retrySession({ signal: tc.signal }, (session) =>
		session.execute<[Row]>(`SELECT document, metadata, embedding FROM \`${TABLE}\``)
	)
	let rows = resultSets[0].rows
	expect(rows).toHaveLength(1)
	expect(rows[0]).toMatchObject({ document: 'before', metadata: { revision: 1 } })
	expect(Array.from(rows[0]!.embedding)).toEqual([0, 0, 128, 63, 0, 0, 0, 0, 1])
})

test('addDocuments returns IDs and results carry score and metadata', async () => {
	await using store = makeStore()

	let docs = [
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

	let ids = await store.addDocuments(docs)
	expect(ids).toHaveLength(3)

	let results = await store.similaritySearchWithScore('database', 2)
	expect(results).toHaveLength(2)

	let [topDoc, topScore] = results[0]!
	expect(topDoc.pageContent).toBeDefined()
	expect(typeof topScore).toBe('number')
	expect(topDoc.metadata).toHaveProperty('source')
	expect(topDoc.id).toBeDefined()
})

test('explicit document ID is preserved', async () => {
	await using store = makeStore()

	let ids = await store.addDocuments([
		new Document({ pageContent: 'with explicit id', metadata: {}, id: 'my-custom-id' }),
		new Document({ pageContent: 'without explicit id', metadata: {} }),
	])

	expect(ids[0]).toBe('my-custom-id')
	expect(ids[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)

	let results = await store.similaritySearch('anything', 10)
	let result = results.find((r) => r.id === 'my-custom-id')
	expect(result).toBeDefined()
	expect(result!.pageContent).toBe('with explicit id')
})

test('UPSERT replaces existing document on same ID', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'original content', metadata: {}, id: 'upsert-id' }),
	])
	await store.addDocuments([
		new Document({ pageContent: 'updated content', metadata: {}, id: 'upsert-id' }),
	])

	let results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(1)
	expect(results[0]!.pageContent).toBe('updated content')
})

function indexingFixture() {
	let clock = 0
	let records = new Map<string, { timestamp: number; source: string | null }>()
	// Only the record manager uses memory; indexing, vector writes and deletion use real YDB.
	let recordManager: RecordManagerInterface = {
		async createSchema() {},
		async getTime() {
			return ++clock
		},
		async update(keys, { timeAtLeast, groupIds }) {
			clock = Math.max(clock, timeAtLeast ?? clock)
			for (let [i, key] of keys.entries()) {
				let source = groupIds?.[i] ?? records.get(key)?.source ?? null
				records.set(key, { timestamp: clock, source })
			}
		},
		async exists(keys) {
			return keys.map((key) => {
				return records.has(key)
			})
		},
		async listKeys({ before = Infinity, limit = Infinity, groupIds }) {
			return [...records]
				.filter(([, { timestamp, source }]) => {
					return timestamp < before && (!groupIds || groupIds.includes(source))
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

	return { records, recordManager }
}

test('LangChain indexing preserves record IDs and removes stale vectors during cleanup', async (tc) => {
	await using client = new QueryClient(driver)
	// LangChain index() does not forward a signal to vector-store methods.
	using _ = addAbortListener(tc.signal, () => {
		client.destroy()
	})
	await using store = makeStore({
		queryClient: client,
	})
	let { records, recordManager } = indexingFixture()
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

test('LangChain incremental indexing can clean up more than 4096 old chunks from one source', async ({
	signal,
}) => {
	await using client = new QueryClient(driver)
	using _ = addAbortListener(signal, () => client.destroy())
	await using vectorStore = makeStore({ queryClient: client, batchSize: 256 })

	let { recordManager } = indexingFixture()
	let options = {
		cleanup: 'incremental',
		sourceIdKey: 'source',
		batchSize: 256,
		cleanupBatchSize: 32,
	} as const
	let previous = Array.from(
		{ length: 4097 },
		(_unused, i) => new Document({ pageContent: 'chunk ' + i, metadata: { source: 'manual' } })
	)
	previous.push(new Document({ pageContent: 'unchanged', metadata: { source: 'other' } }))

	await index({ docsSource: previous, recordManager, vectorStore, options })

	let result = await index({
		docsSource: [new Document({ pageContent: 'new', metadata: { source: 'manual' } })],
		recordManager,
		vectorStore,
		options,
	})

	expect(result.numDeleted).toBe(4097)

	let sql = query(queryClient)
	expect(
		await sql`SELECT document FROM ${sql.identifier(TABLE)} ORDER BY document`.signal(signal)
	).toEqual([[{ document: 'new' }, { document: 'unchanged' }]])
})

test('addDocuments captures the text and nested metadata before calling the embedding provider', async ({
	signal,
}) => {
	let document = new Document({
		id: 'one',
		pageContent: 'original',
		metadata: { tenant: { id: 'public' } },
	})

	await using store = new YDBVectorStore(
		{
			embedDocuments: async (texts) => {
				expect(texts).toEqual(['original'])
				document.metadata.tenant.id = 'other'
				document.pageContent = 'changed'

				return [[1, 0]]
			},
			embedQuery: async () => [1, 0],
		},
		{ queryClient, table: TABLE }
	)

	await store.addDocuments([document], { signal })

	let sql = query(queryClient)
	expect(
		await sql`SELECT document, metadata FROM ${sql.identifier(TABLE)}`.signal(signal)
	).toEqual([[{ document: 'original', metadata: { tenant: { id: 'public' } } }]])
})

test('splits large batch insert into chunks of 32', async () => {
	await using store = makeStore()

	let docs = Array.from(
		{ length: 35 },
		(_, i) => new Document({ pageContent: `document ${i}`, metadata: { i } })
	)

	let ids = await store.addDocuments(docs)
	expect(ids).toHaveLength(35)

	let results = await store.similaritySearch('document', 35)
	expect(results).toHaveLength(35)
})

test('searches by raw embedding vector', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'alpha', metadata: {} }),
		new Document({ pageContent: 'beta', metadata: {} }),
	])

	let queryVector = [0.1, 0.2, 0.3, 0.4]
	let results = await store.similaritySearchVectorWithScore(queryVector, 2)
	expect(results).toHaveLength(2)
	expect(results[0]![0]).toBeInstanceOf(Document)
	expect(typeof results[0]![1]).toBe('number')
})

// ── metadata filter ───────────────────────────────────────────────────

test('metadata filter returns only matching documents', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'wiki 1', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki 2', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki 3', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'docs 1', metadata: { source: 'docs' } }),
		new Document({ pageContent: 'docs 2', metadata: { source: 'docs' } }),
	])

	let wikiResults = await store.similaritySearch('anything', 10, { source: 'wiki' })
	expect(wikiResults).toHaveLength(3)
	expect(wikiResults.every((r) => r.metadata.source === 'wiki')).toBe(true)

	let docsResults = await store.similaritySearch('anything', 10, { source: 'docs' })
	expect(docsResults).toHaveLength(2)
	expect(docsResults.every((r) => r.metadata.source === 'docs')).toBe(true)
})

test('multi-key metadata filter narrows results to all matching keys', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'wiki en', metadata: { source: 'wiki', lang: 'en' } }),
		new Document({ pageContent: 'wiki fr', metadata: { source: 'wiki', lang: 'fr' } }),
		new Document({ pageContent: 'docs en', metadata: { source: 'docs', lang: 'en' } }),
	])

	let results = await store.similaritySearch('anything', 10, { source: 'wiki', lang: 'en' })
	expect(results).toHaveLength(1)
	expect(results[0]!.pageContent).toBe('wiki en')
})

test('LangChain compares JSON scalars as text across multiple metadata paths', async ({
	signal,
}) => {
	await using store = makeStore()
	await store.addDocuments(
		[
			{ id: 'number', pageContent: 'manual', metadata: { revision: 1, source: 'docs' } },
			{ id: 'string', pageContent: 'guide', metadata: { revision: '1', source: 'docs' } },
			{ id: 'other', pageContent: 'other', metadata: { revision: 1, source: 'wiki' } },
			{ id: 'missing', pageContent: 'draft', metadata: { source: 'docs' } },
		],
		{ signal }
	)

	let retriever = store.asRetriever({ filter: { revision: '1', source: 'docs' }, k: 4 })
	let matches = await retriever.invoke('manual', { signal })

	expect(matches.map((doc) => doc.id).sort()).toEqual(['number', 'string'])
})

test('metadata filters distinguish nested JSON paths from quoted literal keys', async (tc) => {
	await using store = makeStore()
	await store.addDocuments(
		[
			new Document({
				id: 'nested',
				pageContent: 'nested tenant',
				metadata: { tenant: { id: 'match' }, 'tenant.id': 'other' },
			}),
			new Document({
				id: 'literal',
				pageContent: 'literal tenant',
				metadata: { tenant: { id: 'other' }, 'tenant.id': 'match' },
			}),
		],
		{ signal: tc.signal }
	)

	let nestedRetriever = store.asRetriever({
		k: 10,
		filter: { 'tenant.id': 'match' },
	})
	let literalRetriever = store.asRetriever({
		k: 10,
		filter: { '"tenant.id"': 'match' },
	})

	let nested = await nestedRetriever.invoke('tenant', {
		signal: tc.signal,
	})
	let literal = await literalRetriever.invoke('tenant', {
		signal: tc.signal,
	})
	expect(
		nested.map((doc) => {
			return doc.id
		})
	).toEqual(['nested'])
	expect(
		literal.map((doc) => {
			return doc.id
		})
	).toEqual(['literal'])
})

test('metadata filter with no matches returns empty array', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'some doc', metadata: { source: 'wiki' } }),
	])

	let results = await store.similaritySearch('anything', 10, { source: 'nonexistent' })
	expect(results).toHaveLength(0)
})

// ── delete ────────────────────────────────────────────────────────────

test('delete by IDs removes specific documents', async () => {
	await using store = makeStore()

	let ids = await store.addDocuments([
		new Document({ pageContent: 'keep me', metadata: {} }),
		new Document({ pageContent: 'delete me', metadata: {} }),
		new Document({ pageContent: 'keep me too', metadata: {} }),
	])

	expect(ids).toHaveLength(3)
	await store.delete({ ids: [ids[1]!] })

	let results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(2)

	let contents = results.map((r) => r.pageContent)
	expect(contents).not.toContain('delete me')
	expect(contents).toContain('keep me')
	expect(contents).toContain('keep me too')
})

test('delete all clears the table', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'one', metadata: {} }),
		new Document({ pageContent: 'two', metadata: {} }),
	])

	await store.delete({ deleteAll: true })

	let results = await store.similaritySearch('anything', 10)
	expect(results).toHaveLength(0)
})

// ── metadata round-trip ───────────────────────────────────────────────

test('metadata types survive JSON round-trip', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({
			pageContent: 'round-trip',
			metadata: { str: 'hello', num: 42, flag: true, nested: { x: 1 } },
		}),
	])

	let results = await store.similaritySearch('anything', 1)
	expect(results).toHaveLength(1)
	expect(results[0]!.metadata).toEqual({ str: 'hello', num: 42, flag: true, nested: { x: 1 } })
})

// ── auxiliary methods ─────────────────────────────────────────────────

test('fromExistingTable connects without CREATE TABLE', async () => {
	await using store1 = makeStore()
	await store1.addDocuments([
		new Document({ pageContent: 'persisted', metadata: { key: 'val' } }),
	])

	await using store2 = YDBVectorStore.fromExistingTable(embeddings, { queryClient, table: TABLE })
	let results = await store2.similaritySearch('persisted', 1)
	expect(results).toHaveLength(1)
	expect(results[0]!.pageContent).toBe('persisted')
	expect(results[0]!.metadata).toEqual({ key: 'val' })
})

test('stores and retrieves documents with quoted column names', async () => {
	let customTable = `${TABLE}_custom`
	await using store = new YDBVectorStore(embeddings, {
		queryClient,
		table: customTable,
		columnMap: {
			id: 'doc-id',
			document: 'doc-text',
			embedding: 'doc-vec',
			metadata: 'doc-meta',
		},
	})

	await store.addDocuments([new Document({ pageContent: 'custom columns', metadata: { x: 1 } })])

	let results = await store.similaritySearch('custom', 1)
	expect(results).toHaveLength(1)
	expect(results[0]!.pageContent).toBe('custom columns')
	expect(results[0]!.metadata).toEqual({ x: 1 })

	await store.drop()
})

test('drop removes the table', async () => {
	let tmpTable = `${TABLE}_drop`
	await using store = new YDBVectorStore(embeddings, { queryClient, table: tmpTable })

	await store.addDocuments([new Document({ pageContent: 'bye', metadata: {} })])
	await store.drop()

	await using store2 = new YDBVectorStore(embeddings, { queryClient, table: tmpTable })
	let ids = await store2.addDocuments([
		new Document({ pageContent: 'hello again', metadata: {} }),
	])
	expect(ids).toHaveLength(1)

	await store2.drop()
})

// ── search strategies ─────────────────────────────────────────────────

test('CosineSimilarity returns highest score first (DESC)', async () => {
	// SyntheticEmbeddings produces content-based vectors, so semantically
	// similar texts get closer vectors — unlike FakeEmbeddings which is fixed.
	let synth = new SyntheticEmbeddings({ vectorSize: 4 })
	await using store = new YDBVectorStore(synth, {
		queryClient,
		table: TABLE,
		strategy: YDBSearchStrategy.CosineSimilarity,
	})

	await store.addDocuments([
		new Document({ pageContent: 'cat', metadata: {} }),
		new Document({ pageContent: 'xyz', metadata: {} }),
	])

	let results = await store.similaritySearchWithScore('cat', 2)
	expect(results).toHaveLength(2)
	// Similarity: higher = better → descending
	expect(results[0]![1]).toBeGreaterThanOrEqual(results[1]![1])
	expect(results[0]![0].pageContent).toBe('cat')
})

test('CosineDistance returns lowest score first (ASC)', async () => {
	let synth = new SyntheticEmbeddings({ vectorSize: 4 })
	await using store = new YDBVectorStore(synth, {
		queryClient,
		table: TABLE,
		strategy: YDBSearchStrategy.CosineDistance,
	})

	await store.addDocuments([
		new Document({ pageContent: 'cat', metadata: {} }),
		new Document({ pageContent: 'xyz', metadata: {} }),
	])

	let results = await store.similaritySearchWithScore('cat', 2)
	expect(results).toHaveLength(2)
	// Distance: lower = better → ascending
	expect(results[0]![1]).toBeLessThanOrEqual(results[1]![1])
	expect(results[0]![0].pageContent).toBe('cat')
})

// ── connectionString mode ─────────────────────────────────────────────

test('connectionString mode creates driver internally and close() releases it', async () => {
	let connTable = `${TABLE}_connstr`
	await using store = new YDBVectorStore(embeddings, {
		connectionString: CONNECTION_STRING,
		table: connTable,
	})

	let ids = await store.addDocuments([
		new Document({ pageContent: 'via connection string', metadata: {} }),
	])
	expect(ids).toHaveLength(1)

	let results = await store.similaritySearch('anything', 1)
	expect(results).toHaveLength(1)
	expect(results[0]!.pageContent).toBe('via connection string')

	await store.drop()
	await store.close()
})

// ── vector index ──────────────────────────────────────────────────────

test('createVectorIndex builds index and search uses it', async () => {
	let indexTable = `${TABLE}_index`
	await using store = new YDBVectorStore(embeddings, {
		queryClient,
		table: indexTable,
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

	let results = await store.similaritySearch('indexed', 3)
	expect(results).toHaveLength(3)
	expect(results[0]!.pageContent).toBeDefined()

	await store.drop()
})

test('createVectorIndex throws when indexEnabled is false', async () => {
	await using store = makeStore({ indexEnabled: false })
	await expect(store.createVectorIndex()).rejects.toThrow('indexEnabled is false')
})

test('rejects an indexed search with a filter and leaves existing rows intact', async () => {
	await using existing = makeStore()
	await existing.addDocuments([{ id: 'keep', pageContent: 'existing', metadata: {} }])

	await using indexed = makeStore({
		indexEnabled: true,
		indexVectorDimension: 4,
	})

	await expect(
		indexed.similaritySearchVectorWithScore([0.1, 0.2, 0.3, 0.4], 1, { k: 'v' })
	).rejects.toThrow('Cannot use metadata filter with vector index enabled')
	expect(
		(await existing.similaritySearch('existing', 1)).map((doc) => {
			return doc.id
		})
	).toEqual(['keep'])
})

// ── concurrency, lifecycle, escaping ──────────────────────────────────

test('serializes concurrent first writes through a single CREATE TABLE', async () => {
	await using store = makeStore()

	await Promise.all(
		Array.from({ length: 5 }, (_, i) =>
			store.addDocuments([new Document({ pageContent: `parallel ${i}`, metadata: { i } })])
		)
	)

	let results = await store.similaritySearch('parallel', 10)
	expect(results).toHaveLength(5)
})

test('recreates the table after drop without re-dropping new data', async () => {
	await using store = makeStore()

	await store.addDocuments([new Document({ pageContent: 'first', metadata: {} })])
	await store.drop()

	await using writer = makeStore()
	await writer.addDocuments([{ pageContent: 'other writer', metadata: {} }])
	await store.addDocuments([{ pageContent: 'second', metadata: {} }])

	let results = await store.similaritySearch('anything', 10)
	expect(
		results
			.map((doc) => {
				return doc.pageContent
			})
			.sort()
	).toEqual(['other writer', 'second'])
})

test('closing a store preserves its borrowed query client and driver', async (tc) => {
	let borrowed = YDBVectorStore.fromExistingTable(embeddings, { queryClient, table: TABLE })
	await borrowed.close()
	await expect(borrowed.similaritySearchVectorWithScore([1, 1, 1, 1], 1)).rejects.toThrow(
		/closed/i
	)

	let ownPool = YDBVectorStore.fromExistingTable(embeddings, { driver, table: TABLE })
	await ownPool.close()

	let { resultSets } = await queryClient.retrySession({ signal: tc.signal }, (session) => {
		return session.execute<[{ n: number }]>('SELECT 1 AS n')
	})

	expect(resultSets[0].rows).toEqual([{ n: 1 }])
})

test('close releases the session pool and refuses further ops', async () => {
	await using store = new YDBVectorStore(embeddings, {
		connectionString: CONNECTION_STRING,
		table: TABLE,
	})

	await store.addDocuments([new Document({ pageContent: 'pre-close', metadata: {} })])
	await store.close()

	await expect(
		store.addDocuments([new Document({ pageContent: 'post-close', metadata: {} })])
	).rejects.toThrow(/closed|pool/i)
})

test('filter value containing a single quote round-trips correctly', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'tricky', metadata: { name: "O'Reilly" } }),
		new Document({ pageContent: 'plain', metadata: { name: 'Smith' } }),
	])

	let results = await store.similaritySearch('anything', 10, { name: "O'Reilly" })
	expect(results).toHaveLength(1)
	expect(results[0]!.metadata.name).toBe("O'Reilly")
})

test('construction throws when indexEnabled is true and indexVectorDimension is missing', () => {
	expect(() => makeStore({ indexEnabled: true })).toThrow(
		/indexVectorDimension must be a positive/
	)
})

// ── retriever ─────────────────────────────────────────────────────────

test('asRetriever().invoke() returns Document instances', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'cats like milk', metadata: { kind: 'animal' } }),
		new Document({ pageContent: 'dogs chase balls', metadata: { kind: 'animal' } }),
		new Document({ pageContent: 'compilers parse tokens', metadata: { kind: 'tech' } }),
	])

	let retriever = store.asRetriever()
	let results = await retriever.invoke('cat animal')

	expect(results.length).toBeGreaterThan(0)
	expect(results[0]).toBeInstanceOf(Document)
	expect(results[0]!.pageContent).toBeDefined()
})

test('asRetriever(k) limits the number of returned documents', async () => {
	await using store = makeStore()

	await store.addDocuments(
		Array.from(
			{ length: 5 },
			(_, i) => new Document({ pageContent: `document ${i}`, metadata: { i } })
		)
	)

	let retriever = store.asRetriever(2)
	let results = await retriever.invoke('document')

	expect(results).toHaveLength(2)
})

test('asRetriever with filter returns only matching documents', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'wiki article one', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'wiki article two', metadata: { source: 'wiki' } }),
		new Document({ pageContent: 'api reference', metadata: { source: 'api' } }),
	])

	let retriever = store.asRetriever({ filter: { source: 'wiki' } })
	let results = await retriever.invoke('anything')

	expect(results).toHaveLength(2)
	expect(results.every((r) => r.metadata.source === 'wiki')).toBe(true)
})

test('asRetriever with explicit searchType similarity returns k Document instances', async () => {
	await using store = makeStore()

	await store.addDocuments([
		new Document({ pageContent: 'alpha', metadata: {} }),
		new Document({ pageContent: 'beta', metadata: {} }),
		new Document({ pageContent: 'gamma', metadata: {} }),
	])

	let retriever = store.asRetriever({ searchType: 'similarity', k: 2 })
	let results = await retriever.invoke('alpha')

	expect(results).toHaveLength(2)
	expect(results[0]).toBeInstanceOf(Document)
})

test('uses explicit vector IDs ahead of Document.id across batches', async () => {
	await using store = makeStore({ batchSize: 1 })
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
		await using client = new QueryClient(driver)
		let table = TABLE + '_borrow'
		await using store = new YDBVectorStore(embeddings, { queryClient: client, table })
		try {
			await store.addDocuments(
				[new Document({ pageContent: 'shared client', metadata: { origin: 'test' } })],
				{ ids: ['shared-id'] }
			)
			let found = await store.similaritySearch('anything', 1, { origin: 'test' })
			expect(found.map((doc) => doc.id)).toEqual(['shared-id'])
			await using second = YDBVectorStore.fromExistingTable(embeddings, {
				queryClient: client,
				table,
			})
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

test('a SQL tag lends its pool without lending a session or transaction', async ({ signal }) => {
	await using sql = query(driver)
	let table = TABLE + '_sql'
	let name = sql.identifier(table)
	let embedDocuments = vi.fn(embeddings.embedDocuments.bind(embeddings))
	let embedQuery = vi.fn(embeddings.embedQuery.bind(embeddings))
	try {
		{
			await using store = new YDBVectorStore({ embedDocuments, embedQuery }, { sql, table })
			await sql.begin({ signal }, async () => {
				await expect(
					store.addDocuments([{ pageContent: 'outside', metadata: {} }], { signal })
				).rejects.toThrow(/outside SQL callbacks/)
			})
			await sql.do({ signal }, async () => {
				await expect(store.similaritySearch('outside', 1)).rejects.toThrow(
					/outside SQL callbacks/
				)
			})
			expect(embedDocuments).not.toHaveBeenCalled()
			expect(embedQuery).not.toHaveBeenCalled()
			await store.addDocuments([{ pageContent: 'shared', metadata: {} }], {
				ids: ['one'],
				signal,
			})
		}
		expect(await sql`SELECT id FROM ${name}`.signal(signal)).toEqual([[{ id: 'one' }]])
	} finally {
		await sql`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(15_000))
	}
})
