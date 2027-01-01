import { create } from '@bufbuild/protobuf'
import { expect, test, vi } from 'vitest'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import {
	TableIndexDescription_Status as IndexStatus,
	VectorIndexSettings_Metric as Metric,
	TableIndexDescriptionSchema,
	FulltextIndexSettings_Tokenizer as Tokenizer,
	VectorIndexSettings_VectorType as VectorType,
} from '@ydbjs/api/table'
import { QueryClient, query } from '@ydbjs/query'
import { Double, Json, type Primitive, Uint32, Uint64, Utf8 } from '@ydbjs/value/primitive'

import { resultPart, startClientServer, statusPart } from '../../query/src/client.fixtures.ts'
import { DocumentConflictError, DocumentStore } from './index.ts'
import { mockTables } from './table.fixtures.ts'

function row(fields: Record<string, Primitive>) {
	return create(ExecuteQueryResponsePartSchema, {
		status: Status.SUCCESS,
		resultSet: {
			columns: Object.entries(fields).map(([name, value]) => {
				return { name, type: value.type.encode() }
			}),
			rows: [
				{
					items: Object.values(fields).map((value) => {
						return value.encode()
					}),
				},
			],
		},
	})
}

let primaryKey = ['documentId', 'chunkIndex']

let embedding = {
	model: 'test',
	dimensions: 2,
	embed: async (texts: readonly string[]) => {
		return texts.map(() => {
			return [1, 0]
		})
	},
}

function documentIndexes(metric = Metric.SIMILARITY_COSINE) {
	let semantic = create(TableIndexDescriptionSchema, {
		name: 'semantic',
		status: IndexStatus.READY,
		indexColumns: ['embedding'],
		type: {
			case: 'globalVectorKmeansTreeIndex',
			value: {
				vectorSettings: {
					settings: {
						metric,
						vectorType: VectorType.FLOAT,
						vectorDimension: embedding.dimensions,
					},
				},
			},
		},
	})
	let lexical = create(TableIndexDescriptionSchema, {
		name: 'lexical',
		status: IndexStatus.READY,
		indexColumns: ['text'],
		type: {
			case: 'globalFulltextRelevanceIndex',
			value: {
				fulltextSettings: {
					columns: [
						{
							column: 'text',
							analyzers: { tokenizer: Tokenizer.STANDARD, useFilterLowercase: true },
						},
					],
				},
			},
		},
	})

	return [semantic, lexical] as const
}

test('invalid document input and unsupported modes fail before opening a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'docs' })

	await expect(store.add({ id: '', text: 'article' })).rejects.toThrow(/id/)
	await expect(store.add({ id: 'a', chunks: [] })).rejects.toThrow(/chunk count/)
	await expect(store.add({ id: 'a', chunks: ['text', ' '] })).rejects.toThrow(/chunk/)
	await expect(store.add({ id: 'a', text: 'text', metadata: { rating: NaN } })).rejects.toThrow(
		/JSON/
	)

	// @ts-expect-error JavaScript can supply both forms.
	await expect(store.add({ id: 'a', text: 'a', chunks: ['b'] })).rejects.toThrow(/either/)

	// @ts-expect-error A model is required for vector queries.
	await expect(store.search({ text: 'a', mode: 'ann', limit: 1 })).rejects.toThrow(/model/)
	// @ts-expect-error The same modes are available for validation and search.
	await expect(store.validate({ mode: 'hybrid' })).rejects.toThrow(/model/)

	expect(() => {
		return new DocumentStore(sql, {
			table: 'docs',
			// @ts-expect-error JavaScript can supply a non-callable query encoder.
			embedding: { ...embedding, embedQuery: true },
		})
	}).toThrow(/embedQuery/)

	await expect(
		store.add({
			id: 'a',
			chunks: Array(2048).fill('passage'),
			metadata: { tag: 'x'.repeat(4096) },
		})
	).rejects.toThrow(/8 MiB/)

	expect(server.createCount).toBe(0)
})

test('rejects oversized passage rows before calling the embedding provider', async () => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})

	await using sql = query(server.driver)

	let calls = 0
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: {
			...embedding,
			async embed(texts) {
				calls++
				return embedding.embed(texts)
			},
		},
	})

	await expect(
		store.add({ id: 'a', chunks: Array(4096).fill('x'.repeat(2000)) })
	).rejects.toThrow(/batch/i)

	expect(calls).toBe(0)
	expect(server.createCount).toBe(0)
})

test('the document budget counts the composite key once per passage', async ({ signal }) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})

	mockTables(server, embedding.model, primaryKey)
	await using sql = query(server.driver)
	let calls = 0
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: async (texts) => {
				calls++
				return embedding.embed(texts)
			},
		},
	})

	// Each row uses 8,002 text bytes and 190 bytes of other fields, exactly 8 MiB in total.
	let chunks = Array<string>(1024).fill('x'.repeat(8002))
	await expect(store.add({ id: 'key', chunks }, signal)).resolves.toMatchObject({
		chunkCount: 1024,
	})

	chunks[0] += 'x'
	await expect(store.add({ id: 'key', chunks }, signal)).rejects.toThrow(/8 MiB/)
	expect(calls).toBe(1)
})

test('embedding survives a transaction replay and is skipped for an unchanged version', async ({
	signal,
}) => {
	let version: string | undefined
	let attempts = 0
	let calls = 0

	using server = await startClientServer({
		async *executeQuery(request) {
			let sql = request.query.value
			if (sql && 'text' in sql && sql.text.startsWith('SELECT')) {
				yield version
					? row({
							documentId: new Utf8('a'),
							chunkIndex: new Uint32(0),
							version: new Utf8(version),
							chunkCount: new Uint32(2),
						})
					: resultPart([])
			} else {
				yield statusPart(++attempts === 1 ? Status.ABORTED : Status.SUCCESS)
			}
		},
	})

	let tables = mockTables(server, embedding.model, primaryKey)
	let descriptions = vi.spyOn(tables, 'get')

	await using client = new QueryClient(server.driver)
	await using store = new DocumentStore(client, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: async (texts) => {
				calls++
				return embedding.embed(texts)
			},
		},
	})

	let input = { id: 'a', chunks: ['one', 'two'] }
	let first = await store.add(input, signal)
	version = first.version

	expect(attempts).toBe(2)
	expect(first).toMatchObject({ changed: true, chunkCount: 2 })

	expect(await store.add(input, signal)).toEqual({ ...first, changed: false })
	await expect(store.add({ ...input, createOnly: true }, signal)).rejects.toBeInstanceOf(
		DocumentConflictError
	)

	expect(calls).toBe(1)
	expect(descriptions).toHaveBeenCalledTimes(1)
	expect(server.commits).toHaveLength(1)
})

test('a failed replacement rolls back the tail deletion in the same transaction', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery(request) {
			let sql = request.query.value
			if (sql && 'text' in sql && sql.text.startsWith('SELECT')) {
				yield row({
					documentId: new Utf8('id'),
					chunkIndex: new Uint32(0),
					version: new Utf8('original'),
					chunkCount: new Uint32(5),
				})
			} else if (sql && 'text' in sql && sql.text.includes('DELETE FROM')) {
				yield row({ affected: new Uint64(2n) })
			} else {
				yield statusPart(Status.BAD_REQUEST)
			}
		},
	})

	mockTables(server, undefined, primaryKey)
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'docs' })

	await expect(
		store.add({ id: 'id', chunks: ['a', 'b', 'c'], expectedVersion: 'original' }, signal)
	).rejects.toMatchObject({ code: Status.BAD_REQUEST })

	let [, deletion, write] = server.executions
	expect(deletion?.query.value).toMatchObject({ text: expect.stringContaining('DELETE FROM') })
	expect(write?.query.value).toMatchObject({ text: expect.stringContaining('UPSERT INTO') })
	expect(deletion?.txControl?.txSelector).toEqual(write?.txControl?.txSelector)
	expect(Object.values(deletion!.parameters).map((p) => p.value!.value.value)).toEqual(
		expect.arrayContaining(['id', 3, 5])
	)
	expect(server.commits).toHaveLength(0)
	expect(server.rollbacks).toHaveLength(1)

	await expect(
		store.add({ id: 'id', text: 'other', expectedVersion: 'stale' }, signal)
	).rejects.toBeInstanceOf(DocumentConflictError)

	expect(await store.delete('id', signal)).toBe(true)
	expect(server.commits).toHaveLength(1)
})

test('search preserves passage identity, exposes only native scores and never returns vectors', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery(request) {
			let sql = request.query.value

			if (sql && 'text' in sql && sql.text.includes('SELECT')) {
				let key = { documentId: new Utf8('guide'), chunkIndex: new Uint32(1) }
				let fields = {
					text: new Utf8('restore'),
					metadata: new Json('{"lang":"en"}'),
					version: new Utf8('v'),
				}

				yield sql.text.includes('HybridRank')
					? row({ ...key, ...fields })
					: row({ ...key, score: new Double(1), ...fields })
			} else {
				yield statusPart(Status.SUCCESS)
			}
		},
	})

	let tables = mockTables(server, undefined, primaryKey)
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'docs', embedding })

	await store.create(signal)
	await store.createVectorIndex(signal)

	let [table] = tables.values()
	table!.indexes.push(...documentIndexes())
	let describe = vi.spyOn(tables, 'get')

	let passage = {
		id: 'guide',
		chunkIndex: 1,
		text: 'restore',
		metadata: { lang: 'en' },
		version: 'v',
	}
	let request = { text: 'restore', limit: 1 }

	expect(await store.search(request, signal)).toEqual([{ ...passage, score: 1 }])
	expect(await store.search({ ...request, mode: 'knn' }, signal)).toEqual([
		{ ...passage, score: 1 },
	])
	expect(await store.search({ ...request, mode: 'ann' }, signal)).toEqual([
		{ ...passage, score: 1 },
	])

	expect(await store.search({ ...request, mode: 'hybrid' }, signal)).toEqual([passage])
	expect(describe).toHaveBeenCalledTimes(1)
})

test('a building index blocks the fallback encoder and can become ready on the next search', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})
	let tables = mockTables(server, undefined, primaryKey)
	await using sql = query(server.driver)

	let embed = vi.fn(embedding.embed)
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: { ...embedding, embed },
	})
	await store.create(signal)

	let [table] = tables.values()

	// Readiness must be checked before interpreting the vector settings.
	table!.indexes.push(
		create(TableIndexDescriptionSchema, {
			name: 'semantic',
			status: IndexStatus.BUILDING,
			indexColumns: ['embedding'],
			type: { case: 'globalVectorKmeansTreeIndex', value: {} },
		})
	)
	let describe = vi.spyOn(tables, 'get')
	let request = { text: 'restore', mode: 'ann', limit: 1 } as const

	await expect(store.search(request, signal)).rejects.toThrow(/semantic.*not ready/)
	expect(embed).not.toHaveBeenCalled()
	expect(describe).toHaveBeenCalledTimes(1)

	table!.indexes = [documentIndexes()[0]]
	await store.search(request, signal)
	await store.search(request, signal)
	expect(embed).toHaveBeenCalledTimes(2)
	expect(describe).toHaveBeenCalledTimes(2)
})

test('a ready index with the wrong metric cannot trigger a query embedding', async ({ signal }) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})
	let tables = mockTables(server, undefined, primaryKey)
	await using sql = query(server.driver)

	let embedQuery = vi.fn(async () => [1, 0])
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: { ...embedding, embedQuery },
	})
	await store.create(signal)

	let [table] = tables.values()
	let [semantic] = documentIndexes(Metric.DISTANCE_EUCLIDEAN)
	table!.indexes.push(semantic)
	let request = { text: 'restore', limit: 1 }

	await store.validate({ mode: 'knn' }, signal)
	await expect(store.search({ ...request, mode: 'ann' }, signal)).rejects.toThrow(
		/semantic.*similarity=cosine/
	)
	expect(embedQuery).not.toHaveBeenCalled()

	await store.search({ ...request, mode: 'knn' }, signal)
	expect(embedQuery).toHaveBeenCalledTimes(1)
})

test('asymmetric encoders distinguish a single passage from the same query text', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})

	let tables = mockTables(server, undefined, primaryKey)
	await using sql = query(server.driver)
	let writes: string[][] = []
	let queries: string[] = []

	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: async (texts) => {
				writes.push([...texts])
				return embedding.embed(texts)
			},

			embedQuery: async (text, operation) => {
				operation.throwIfAborted()
				queries.push(text)
				return Float32Array.of(0, 1)
			},
		},
	})

	await store.create(signal)

	let [table] = tables.values()
	table!.indexes.push(...documentIndexes())
	let describe = vi.spyOn(tables, 'get')

	let text = 'restore'
	await store.add({ id: 'guide', text }, signal)
	await store.search({ text, limit: 1 }, signal)

	expect(writes).toEqual([[text]])
	expect(queries).toEqual([])

	await store.search({ mode: 'knn', text, limit: 1 }, signal)
	await store.search({ mode: 'ann', text, limit: 1 }, signal)
	await store.search({ mode: 'hybrid', text, limit: 1 }, signal)

	expect(queries).toEqual([text, text, text])
	expect(describe).toHaveBeenCalledTimes(1)
	expect(writes).toEqual([[text]])
})

test('query embeddings must pass dimension, finite and cosine checks before search', async () => {
	using server = await startClientServer()
	mockTables(server, embedding.model, primaryKey)
	await using sql = query(server.driver)

	let vector = [1]
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: { ...embedding, embedQuery: async () => vector },
	})

	let request = { mode: 'knn', text: 'restore', limit: 1 } as const
	await expect(store.search(request)).rejects.toThrow(/2 coordinates/)

	vector = [NaN, 0]
	await expect(store.search(request)).rejects.toThrow(/finite/)

	vector = [0, 0]
	await expect(store.search(request)).rejects.toThrow(/nonzero/)

	expect(server.executions).toHaveLength(0)
})

test('a cancelled query stops waiting for a slow encoder without sending a query', async ({
	signal,
}) => {
	using server = await startClientServer()
	mockTables(server, embedding.model, primaryKey)
	await using sql = query(server.driver)

	let entered = Promise.withResolvers<AbortSignal>()
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: {
			...embedding,
			embedQuery: (_text, operation) => {
				entered.resolve(operation)
				return new Promise<never>(() => {})
			},
		},
	})

	let controller = new AbortController()
	let pending = store.search(
		{ mode: 'knn', text: 'restore', limit: 1 },
		AbortSignal.any([signal, controller.signal])
	)

	let operation = await entered.promise
	controller.abort()

	await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
	expect(operation.aborted).toBe(true)
	expect(server.executions).toHaveLength(0)
})

test('disposal aborts a pending model call before any write and leaves the pool open', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery(request) {
			let sql = request.query.value
			yield sql && 'text' in sql && sql.text.includes('DELETE FROM')
				? row({ affected: new Uint64(0n) })
				: resultPart([])
		},
	})

	mockTables(server, embedding.model, primaryKey)
	await using client = new QueryClient(server.driver)

	let entered = Promise.withResolvers<AbortSignal>()
	using store = new DocumentStore(client, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: (_texts, operation) => {
				entered.resolve(operation)
				return new Promise<never>(() => {})
			},
		},
	})

	expect(await store.get('x', signal)).toBeUndefined()
	expect(await store.delete('x', signal)).toBe(false)

	let pending = store.add({ id: 'x', text: 'hello' }, signal)
	let operation = await entered.promise
	store[Symbol.dispose]()

	expect(operation.aborted).toBe(true)
	await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
	expect(client.closed).toBe(false)
	expect(server.executions).toHaveLength(3)
})

test('get reads metadata once, skips embeddings and rejects an incomplete snapshot', async ({
	signal,
}) => {
	let remaining = 1
	let documentId = new Utf8('guide')
	let version = new Utf8('v1')

	using server = await startClientServer({
		async *executeQuery(request) {
			let sql = request.query.value
			if (sql && 'text' in sql && sql.text.includes('metadata')) {
				yield row({
					documentId,
					chunkIndex: new Uint32(0),
					version,
					chunkCount: new Uint32(2),
					text: new Utf8('one'),
					metadata: new Json('{"language":"en"}'),
				})
			} else if (remaining-- > 0) {
				yield row({ documentId, chunkIndex: new Uint32(1), version, text: new Utf8('two') })
			} else {
				yield resultPart([])
			}
		},
	})

	mockTables(server, embedding.model, primaryKey)
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'guides', embedding })

	expect(await store.get('guide', signal)).toEqual({
		id: 'guide',
		version: 'v1',
		chunks: ['one', 'two'],
		metadata: { language: 'en' },
	})

	for (let execution of server.executions) {
		expect(execution.query.value).not.toMatchObject({
			text: expect.stringContaining('embedding'),
		})
	}

	expect(server.executions[1]?.query.value).not.toMatchObject({
		text: expect.stringContaining('metadata'),
	})

	await expect(store.get('guide', signal)).rejects.toThrow(/Missing document passages/)
})

test('a document keeps one table and encoder even when configuration uses getters', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})
	mockTables(server, 'first-model', primaryKey)
	await using sql = query(server.driver)

	let tables = ['first', 'second']
	let models = ['first-model', 'second-model']

	await using store = new DocumentStore(sql, {
		get table() {
			return tables.shift()!
		},
		embedding: {
			...embedding,
			get model() {
				return models.shift()!
			},
		},
	})

	await store.add({ id: 'guide', text: 'backup' }, signal)
	expect(tables).toEqual(['second'])
	expect(models).toEqual(['second-model'])

	for (let execution of server.executions) {
		expect(execution.query.value).toMatchObject({ text: expect.stringContaining('`first`') })
	}
})

test('closed clients refuse new searches before either embedding callback', async () => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let calls = 0

	await using store = new DocumentStore(client, {
		table: 'docs',
		embedding: {
			...embedding,
			embedQuery: async () => {
				calls++
				return [1, 0]
			},
		},
	})
	await using fallback = new DocumentStore(client, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: async () => {
				calls++
				return [[1, 0]]
			},
		},
	})

	await client.close()

	await expect(store.search({ mode: 'knn', text: 'private', limit: 1 })).rejects.toThrow(/closed/)
	await expect(fallback.search({ mode: 'hybrid', text: 'private', limit: 1 })).rejects.toThrow(
		/closed/
	)
	expect(calls).toBe(0)
})

test('document conditions cannot accidentally become unconditional writes', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'docs' })
	let doc = { id: 'key', text: 'backup' }

	// @ts-expect-error A failed lookup must not silently disable the precondition.
	await expect(store.add({ ...doc, expectedVersion: undefined })).rejects.toThrow(
		/expectedVersion/
	)
	// @ts-expect-error Choose one precondition per write.
	await expect(store.add({ ...doc, expectedVersion: 'v1', createOnly: true })).rejects.toThrow(
		/createOnly/
	)
	// @ts-expect-error A false createOnly flag can hide an unintended overwrite.
	await expect(store.add({ ...doc, createOnly: false })).rejects.toThrow(/createOnly/)
	// @ts-expect-error JavaScript metadata can change its serialized shape.
	await expect(store.add({ ...doc, metadata: { toJSON: () => null } })).rejects.toThrow(/object/)

	expect(server.createCount).toBe(0)
})

test('invalid context boundaries and stale-read options fail before opening a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, { table: 'docs' })

	let request = { id: 'guide', around: 0 }

	await expect(store.getChunks({ ...request, id: ' ' })).rejects.toThrow(/id/)
	await expect(store.getChunks({ ...request, around: 4096 })).rejects.toThrow(/around/)
	await expect(store.getChunks({ ...request, before: -1 })).rejects.toThrow(/before/)
	await expect(store.getChunks({ ...request, after: 1.5 })).rejects.toThrow(/after/)
	await expect(store.getChunks({ ...request, version: '' })).rejects.toThrow(/version/)
	// @ts-expect-error Explicit undefined must not suppress a requested version check.
	await expect(store.getChunks({ ...request, version: undefined })).rejects.toThrow(/version/)
	await expect(store.getChunks(request, AbortSignal.abort())).rejects.toMatchObject({
		name: 'AbortError',
	})

	expect(server.createCount).toBe(0)
})

test('a fallback query encoder must return exactly one embedding', async ({ signal }) => {
	using server = await startClientServer()
	mockTables(server, embedding.model, primaryKey)
	await using sql = query(server.driver)
	await using store = new DocumentStore(sql, {
		table: 'docs',
		embedding: {
			...embedding,
			embed: async () => [
				[1, 0],
				[0, 1],
			],
		},
	})

	await expect(store.search({ mode: 'knn', text: 'restore', limit: 1 }, signal)).rejects.toThrow(
		/one embedding/
	)
	expect(server.executions).toHaveLength(0)
})
