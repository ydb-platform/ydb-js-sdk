import { test as base, expect, vi } from 'vitest'

import { abortable } from '@ydbjs/abortable'
import { query } from '@ydbjs/query'
import { DocumentConflictError, DocumentStore, SearchCollection } from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import { Json, JsonType, Uint32Type, Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector, Int8Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

let fields = {
	id: new Uint64Type(),
	title: new Utf8Type(),
	language: new Utf8Type(),
	year: new Uint32Type(),
	embedding: { vector: Float32Vector, dimensions: 3 },
}

let semantic = {
	kind: 'vector',
	field: 'embedding',
	similarity: 'cosine',
	prefix: ['language'],
	clusters: 2,
	levels: 1,
} as const

let articles = [
	{ id: 1n, title: 'storage', language: 'ru', year: 2020, embedding: [0, 0, 1] },
	{ id: 2n, title: 'queries', language: 'ru', year: 2021, embedding: [4, 3, 0] },
	{ id: 3n, title: 'transactions', language: 'ru', year: 2024, embedding: [0, 1, 0] },
	{ id: 4n, title: 'storage', language: 'en', year: 2025, embedding: [1, 0, 0] },
	{ id: 5n, title: 'queries', language: 'en', year: 2023, embedding: [0, 1, 0] },
]

test('preserves unsigned IDs and vector views across replacement, lookup and deletion', async ({
	db: { sql, table },
	signal,
}) => {
	let definition = { table, primaryKey: ['id'], fields } as const

	let id = 2n ** 63n + 1n
	let original = { id, title: 'first', language: 'ru', year: 2024, embedding: [1, 0, 0] }
	let replacement = {
		...original,
		title: "O'Reilly",
		year: 0xffff_ffff,
		embedding: Float32Array.of(99, 0, 1, 0, 99).subarray(1, 4),
	}

	{
		await using collection = new SearchCollection(sql, definition)
		await collection.create(signal)

		await collection.upsert([original, { ...original, id: 1n }], signal)
		await collection.upsert([replacement], signal)

		expect(await collection.get([new Uint64(id), 1n, id, 42n], signal)).toEqual([
			replacement,
			{ ...original, id: 1n, embedding: Float32Array.of(1, 0, 0) },
		])

		await collection.delete([id], signal)
	}

	await using reopened = new SearchCollection(sql, definition)
	await reopened.validate(signal)

	expect(await reopened.get([id, 1n], signal)).toEqual([
		{ ...original, id: 1n, embedding: Float32Array.of(1, 0, 0) },
	])
})

test('get and search preserve JSON null and SQL NULL through a full replacement', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: {
			id: new Uint64Type(),
			metadata: new OptionalType(new JsonType()),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await docs.create(signal)
	await docs.upsert(
		[
			{ id: 1n, metadata: new Json('null'), embedding: [1, 0] },
			{ id: 2n, metadata: null, embedding: [2, 0] },
			{ id: 3n, metadata: { tag: null }, embedding: [3, 0] },
		],
		signal
	)

	let records = await docs.get([1n, 2n, 3n], signal)
	await docs.upsert(records, signal)

	let [missing] =
		await sql`SELECT id FROM ${sql.identifier(table)} WHERE metadata IS NULL`.signal(signal)
	expect(missing).toEqual([{ id: 2n }])

	let hits = await docs.knn(
		{ field: 'embedding', vector: [1, 0], distance: 'euclidean', limit: 3 },
		signal
	)

	expect(hits[0]!.fields.metadata).toBeInstanceOf(Json)
	expect(hits[1]!.fields.metadata).toBeNull()
	expect(hits[2]!.fields.metadata).toEqual({ tag: null })
	expect(hits[2]!.score).toBe(2)
})

test('group writes preserve other sources and roll back with the caller', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { ...fields, author: new OptionalType(new Utf8Type()) },
	})
	await docs.create(signal)

	let rows = articles.map((row) => {
		return { ...row, author: 'Ada' }
	})
	await docs.upsert(rows, signal)
	expect(await docs.count(signal)).toBe(5n)

	let filter = { language: 'ru' }
	expect(await docs.count({ filter }, signal)).toBe(3n)
	await expect(docs.deleteWhere({ filter, maxRows: 2 }, signal)).rejects.toThrow(/maxRows/)

	let keep = { ...rows[0]!, title: 'updated' }
	let add = { ...keep, id: 6n, title: 'new' }

	await expect(
		docs.replaceWhere({ filter, maxRows: 5, records: [{ ...add, id: 4n }] }, signal)
	).rejects.toThrow(/another group/)
	expect(await docs.count(signal)).toBe(5n)

	expect(await docs.replaceWhere({ filter, maxRows: 4, records: [keep, add] }, signal)).toBe(3)
	expect(await docs.get([6n, 1n, 6n, 3n, 4n], { fields: ['title'] }, signal)).toEqual([
		{ id: 6n, title: 'new' },
		{ id: 1n, title: 'updated' },
		{ id: 4n, title: rows[3]!.title },
	])

	await docs.patch(6n, { author: null, year: 2031 }, signal)
	await docs.patch(100n, { year: 2031 }, signal)

	expect(await docs.get([6n, 100n], signal)).toEqual([
		{ ...add, year: 2031, author: null, embedding: Float32Array.from(add.embedding) },
	])

	let rollback = new Error('rollback')

	await expect(
		sql.begin({ signal }, async (tx) => {
			let records = docs.withTransaction(tx)
			await records.patch(1n, { year: 2030 })

			expect(
				await records.deleteWhere({
					filter: { language: 'ru', year: { gte: 2030 } },
					maxRows: 2,
				})
			).toBe(2)
			expect(await records.count()).toBe(2n)

			throw rollback
		})
	).rejects.toMatchObject({ cause: rollback })

	expect(await docs.count(signal)).toBe(4n)

	expect(await docs.deleteWhere({ filter, maxRows: 2 }, signal)).toBe(2)
	expect(await docs.deleteWhere({ filter, maxRows: 2 }, signal)).toBe(0)
	expect(await docs.count(signal)).toBe(2n)
})

test('transaction reads its own writes and the outer rollback discards them', async ({
	db: { sql, table },
	signal,
}) => {
	await using collection = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), title: new Utf8Type() },
	})
	await collection.create(signal)

	let row = { id: 'draft', title: 'private draft' }
	let rollback = new Error('discard draft')

	await expect(
		sql.begin({ signal }, async (tx) => {
			let scoped = collection.withTransaction(tx)

			await scoped.upsert([row])
			await tx`UPDATE ${sql.identifier(table)} SET title = ${'edited'} WHERE id = ${row.id}`

			expect(await scoped.get([row.id])).toEqual([{ ...row, title: 'edited' }])
			throw rollback
		})
	).rejects.toMatchObject({ cause: rollback })

	expect(await collection.get([row.id], signal)).toEqual([])
})

test('a nested SQL client cannot make a collection escape an outer rollback', async ({
	db: { sql, driver, table },
	signal,
}) => {
	await using other = query(driver, { poolOptions: { maxSize: 1 } })
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), title: new Utf8Type() },
	})
	await docs.create(signal)

	let row = { id: 'draft', title: 'Private draft' }
	let rollback = new Error('discard draft')

	await expect(
		sql.begin({ signal }, async (tx) => {
			await other.do({ signal }, async () => {
				await expect(docs.upsert([row], signal)).rejects.toThrow(/withTransaction/)
				await docs.withTransaction(tx).upsert([row])

				let [rows] = await sql`
					SELECT title FROM ${sql.identifier(table)} WHERE id = ${row.id}
				`
				expect(rows).toEqual([{ title: row.title }])
			})

			throw rollback
		})
	).rejects.toMatchObject({ cause: rollback })

	expect(await docs.get([row.id], signal)).toEqual([])
})

test('exact search filters before limiting and projects only selected fields', async ({
	db: { sql, table },
	signal,
}) => {
	await using collection = new SearchCollection(sql, { table, primaryKey: ['id'], fields })
	await collection.create(signal)
	await collection.upsert(articles, signal)

	let hits = await collection.knn(
		{
			field: 'embedding',
			vector: [1, 0, 0],
			distance: 'euclidean',
			filter: {
				language: 'ru',
				$or: [{ year: { gte: 2024 } }, { title: 'queries' }],
			},
			fields: ['title', 'year'],
			limit: 2,
		},
		signal
	)

	expect(hits.map((hit) => hit.key)).toEqual([3n, 2n])
	expect(hits[0]!.fields).toEqual({ title: 'transactions', year: 2024 })
	expect(hits[0]!.score).toBeCloseTo(Math.sqrt(2))
	expect(hits[1]!.score).toBeCloseTo(Math.sqrt(18))
})

test('MMR selects within the filtered pool and returns only projected fields in selection order', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, { table, primaryKey: ['id'], fields })
	await docs.create(signal)

	let vectors = [
		[1, 0, 0],
		[1, 0, 0],
		[0, 1, 0],
		[-1, 0, 0],
		[-1, 0, 0],
	]
	let records = vectors.map((embedding, i) => ({
		id: BigInt(i + 1),
		title: 'title' + i,
		language: i === 3 ? 'fr' : 'en',
		year: 2020,
		embedding,
	}))
	await docs.upsert(records, signal)

	let options = {
		field: 'embedding',
		vector: [1, 0, 0],
		distance: 'euclidean',
		fields: ['title'],
		filter: { language: 'en' },
		limit: 3,
		mmr: { fetchK: 4, lambda: 0 },
	} as const

	let diverse = await docs.knn(options, signal)
	expect(diverse.map((hit) => hit.key)).toEqual([1n, 5n, 3n])
	expect(diverse[1]).toEqual({ key: 5n, score: 2, fields: { title: 'title4' } })

	let closest = await docs.knn({ ...options, fields: [], mmr: { fetchK: 4, lambda: 1 } }, signal)
	expect(closest.map((hit) => hit.key)).toEqual([1n, 2n, 3n])
	expect(closest[0]?.fields).toEqual({})

	let few = await docs.knn(
		{ ...options, fields: ['embedding'], filter: { language: 'fr' } },
		signal
	)
	expect(few).toHaveLength(1)
	expect(few[0]?.fields.embedding).toEqual(Float32Array.of(-1, 0, 0))
	expect(await docs.knn({ ...options, filter: { language: 'de' } }, signal)).toEqual([])
})

test('MMR keeps ANN prefix, native scores and the cancellation budget', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields,
		indexes: { semantic },
	})
	await docs.create(signal)
	await docs.upsert(articles, signal)
	await docs.createIndex('semantic', signal)

	let request = {
		prefix: { language: 'ru' },
		searchTopSize: 2,
		vector: [1, 0, 0],
		fields: ['title'],
		limit: 2,
		mmr: { fetchK: 3, lambda: 0.2 },
	} as const

	let hits = await docs.ann(request, signal)
	expect(hits[0]?.key).toBe(2n)
	expect(hits[0]?.score).toBeCloseTo(0.8)
	expect(hits[1]?.key).toBe(1n)
	expect(hits[1]?.fields).toEqual({ title: 'storage' })
	await expect(docs.ann(request, AbortSignal.abort())).rejects.toMatchObject({
		name: 'AbortError',
	})
})

test('ANN searches the bound prefix and validation catches changed dimensions', async ({
	db: { sql, table },
	signal,
}) => {
	let definition = { table, primaryKey: ['id'], fields, indexes: { semantic } } as const
	await using collection = new SearchCollection(sql, definition)

	await collection.create(signal)
	await collection.upsert(articles, signal)
	await collection.createIndex('semantic', signal)
	await collection.validate(signal)

	let hits = await collection.ann(
		{
			index: 'semantic',
			vector: [1, 0, 0],
			prefix: { language: 'ru' },
			searchTopSize: 2,
			limit: 1,
		},
		signal
	)

	expect(hits).toHaveLength(1)
	expect(hits[0]!.key).toBe(2n)
	expect(hits[0]!.score).toBeCloseTo(0.8)
	expect(hits[0]!.fields).toEqual({ language: 'ru', title: 'queries', year: 2021 })

	let reranked = await collection.knn(
		{
			field: 'embedding',
			vector: [1, 0, 0],
			distance: 'euclidean',
			filter: {
				id: {
					in: hits.map((hit) => {
						return hit.key
					}),
				},
			},
			limit: 2,
		},
		signal
	)

	expect(
		reranked.map((hit) => {
			return hit.key
		})
	).toEqual([2n])
	expect(reranked[0]!.score).toBeCloseTo(Math.sqrt(18))

	await using incompatible = new SearchCollection(sql, {
		...definition,
		fields: { ...fields, embedding: { vector: Float32Vector, dimensions: 4 } },
	})
	await expect(incompatible.validate(signal)).rejects.toThrow(/semantic.*4-dimensional/)

	let actual = await incompatible.describe(signal)
	expect(incompatible.definition.fields.embedding.dimensions).toBe(4)
	expect(actual.primaryKey).toEqual(['id'])
	expect(actual.indexes).toContainEqual(
		expect.objectContaining({
			name: 'semantic',
			kind: 'vector',
			status: 'ready',
			vector: expect.objectContaining({ dimensions: 3, metric: 'similarity_cosine' }),
		})
	)
})

test('keywords and score-like column names retain their meaning in exact cosine search', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: {
			id: new Uint64Type(),
			list: new Utf8Type(),
			_search_score: { vector: Float32Vector, dimensions: 2 },
			_f0: new Utf8Type(),
		},
	})

	await docs.create(signal)
	let count = await docs.import(
		[
			{ id: 1n, list: 'zero', _search_score: [0, 0], _f0: 'empty' },
			{ id: 2n, list: 'actual', _search_score: [1, 1], _f0: 'selected' },
		],
		{ batchSize: 1 },
		signal
	)
	expect(count).toBe(2)

	let hits = await docs.knn(
		{
			field: '_search_score',
			vector: [0, 1],
			similarity: 'cosine',
			fields: ['list', '_f0'],
			limit: 2,
		},
		signal
	)

	expect(hits).toHaveLength(1)
	expect(hits[0]!.fields).toEqual({ list: 'actual', _f0: 'selected' })
	expect(hits[0]!.score).toBeCloseTo(Math.SQRT1_2)
})

test('cosine excludes stored vectors with unsafe norms and rejects unsafe query vectors', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Uint64Type(), embedding: { vector: Float32Vector, dimensions: 2 } },
	})

	await docs.create(signal)
	await docs.upsert(
		[
			{ id: 1n, embedding: [-1, 0] },
			{ id: 2n, embedding: [1e-12, 0] },
			{ id: 3n, embedding: [1e10, 0] },
		],
		signal
	)

	let request = { field: 'embedding', similarity: 'cosine', limit: 3 } as const
	await expect(docs.knn({ ...request, vector: [1e-30, 0] }, signal)).rejects.toThrow(/norm/)
	expect(await docs.knn({ ...request, vector: [1, 0] }, signal)).toEqual([
		{ key: 1n, score: -1, fields: {} },
	])

	let euclidean = await docs.knn(
		{ field: 'embedding', distance: 'euclidean', vector: [1e-12, 0], limit: 1 },
		signal
	)
	expect(euclidean[0]!.key).toBe(2n)
})

let main = process.env.YDB_SEARCH_HYBRID === '1'

test.runIf(main)(
	'BM25 combines text relevance with typed filters without vectors',
	async ({ db: { sql, table }, signal }) => {
		await using collection = new SearchCollection(sql, {
			table,
			primaryKey: ['id'],
			fields: {
				id: new Uint64Type(),
				title: new Utf8Type(),
				language: new Utf8Type(),
				year: new Uint32Type(),
			},
			indexes: { lexical: { kind: 'fulltext', field: 'title', ranking: 'bm25' } },
		})

		await collection.create(signal)
		await collection.upsert(
			articles.map(({ id, title, language, year }) => {
				return { id, title, language, year }
			}),
			signal
		)

		await collection.createIndex('lexical', signal)
		await collection.validate(signal)

		let hits = await collection.fulltext(
			{
				index: 'lexical',
				text: 'storage',
				filter: { $and: [{ year: { gte: 2020 } }, { $not: { language: 'en' } }] },
				fields: ['title'],
				limit: 5,
			},
			signal
		)

		expect(hits).toHaveLength(1)
		expect(hits[0]!.key).toBe(1n)
		expect(hits[0]!.fields).toEqual({ title: 'storage' })
		expect(hits[0]!.score).toBeGreaterThan(0)
	}
)

test.runIf(main)(
	'BM25 preserves application Utf8 keys across index backfill, replacement and deletion',
	async ({ db: { sql, table }, signal }) => {
		await using docs = new SearchCollection(sql, {
			table,
			primaryKey: ['id'],
			fields: { id: new Utf8Type(), title: new Utf8Type(), category: new Utf8Type() },
			indexes: { titles: { kind: 'fulltext', field: 'title', ranking: 'bm25' } },
		})

		await docs.create(signal)
		let original = { id: 'manual:42', title: 'Query retries', category: 'sdk' }
		await docs.upsert([original], signal)
		await docs.createIndex('titles', signal)
		await docs.validate(signal)

		let request = {
			index: 'titles',
			text: 'query retries',
			filter: { $or: [{ category: 'sdk' }, { category: 'operations' }] },
			limit: 10,
		} as const

		let before = await docs.fulltext(request, signal)
		expect(
			before.map((hit) => {
				return hit.key
			})
		).toEqual([original.id])

		await docs.upsert(
			[
				{ ...original, title: 'Query planning' },
				{ id: 'manual:43', title: 'Retries for a query', category: 'operations' },
				{ id: 'manual:44', title: 'Query retries', category: 'archived' },
			],
			signal
		)

		let after = await docs.fulltext(request, signal)
		expect(
			after.map((hit) => {
				return hit.key
			})
		).toEqual(['manual:43'])

		await docs.delete(['manual:43'], signal)
		expect(await docs.fulltext(request, signal)).toEqual([])
	}
)

test.runIf(main)(
	'hybrid binds both index prefixes and only filters the fused candidates',
	async ({ db: { sql, table }, signal }) => {
		await using collection = new SearchCollection(sql, {
			table,
			primaryKey: ['id'],
			fields,

			indexes: {
				lexical: {
					kind: 'fulltext',
					field: 'title',
					ranking: 'bm25',
					prefix: ['language'],
				},
				semantic,
			},
		})

		await collection.create(signal)
		await collection.upsert(articles, signal)
		await collection.createIndex('lexical', signal)
		await collection.createIndex('semantic', signal)
		await collection.validate(signal)

		// Visit both leaves. The text and vector winners tie under RRF, so their order is unspecified.
		let request = {
			text: 'storage',
			vector: [1, 0, 0],
			candidates: { text: 1, vector: 1 },
			searchTopSize: 2,
			prefix: { language: 'ru' },
			fields: ['title'],
			limit: 2,
		} as const

		let hits = await collection.hybrid(request, signal)

		expect(hits).toHaveLength(2)
		expect(hits).toEqual(
			expect.arrayContaining([
				{ key: 1n, fields: { title: 'storage' } },
				{ key: 2n, fields: { title: 'queries' } },
			])
		)

		let weighted = await collection.hybrid(
			{ ...request, fusion: { kind: 'rrf', weights: { text: 1, vector: 2 } } },
			signal
		)
		expect(weighted[0]?.key).toBe(2n)

		let diverse = await collection.hybrid(
			{
				...request,
				candidateFilter: { year: { gte: 2020 } },
				mmr: { fetchK: 2, lambda: 0.3 },
			},
			signal
		)
		expect(diverse).toEqual([
			{ key: 2n, fields: { title: 'queries' } },
			{ key: 1n, fields: { title: 'storage' } },
		])

		// Document 3 satisfies the year predicate but was outside both one-document pools.
		expect(
			await collection.hybrid(
				{ ...request, candidateFilter: { year: { gte: 2024 } } },
				signal
			)
		).toEqual([])
	}
)

let passageFields = {
	documentId: new Utf8Type(),
	chunkIndex: new Uint32Type(),
	chunkCount: new Uint32Type(),
	version: new Utf8Type(),
	text: new Utf8Type(),
	metadata: new JsonType(),
}

let passagesDefinition = {
	fields: passageFields,
	primaryKey: ['documentId', 'chunkIndex'],
} as const

test('document operations reject a table keyed by a synthetic string without changing it', async ({
	db: { sql, table },
	signal,
}) => {
	await using legacy = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), ...passageFields },
	})
	await legacy.create(signal)

	let original = {
		id: 'guide#0',
		documentId: 'guide',
		chunkIndex: 0,
		chunkCount: 1,
		version: 'v1',
		text: 'original',
		metadata: {},
	}

	await legacy.upsert([original], signal)

	await using store = new DocumentStore(sql, { table })
	await expect
		.soft(store.search({ text: 'original', limit: 1 }, signal))
		.rejects.toThrow(/primary key/i)
	await expect.soft(store.validate(signal)).rejects.toThrow(/primary key/i)
	await expect.soft(store.get('guide', signal)).rejects.toThrow(/primary key/i)
	await expect
		.soft(store.add({ id: 'guide', text: 'updated' }, signal))
		.rejects.toThrow(/primary key/i)
	await expect.soft(store.delete('guide', signal)).rejects.toThrow(/primary key/i)

	expect(await legacy.get([original.id], signal)).toEqual([original])
})

test('document reads reject mixed versions and missing passages', async ({
	db: { sql, table },
	signal,
}) => {
	await using passages = new SearchCollection(sql, { table, ...passagesDefinition })
	await passages.create(signal)

	await using store = new DocumentStore(sql, { table })
	let id = 'guide'
	let tail = { documentId: id, chunkIndex: 2 }

	await store.add({ id, chunks: ['first', 'second', 'last'] }, signal)

	await passages.patch(tail, { version: 'different' }, signal)
	await expect(store.get(id, signal)).rejects.toThrow(/Inconsistent document passage/)

	await passages.delete([tail], signal)
	await expect(store.get(id, signal)).rejects.toThrow(/Missing document passages/)
})

test.runIf(main)(
	'replacing a document removes obsolete passages and preserves adjacent IDs',
	async ({ db: { sql, table }, signal }) => {
		await using store = new DocumentStore(sql, { table })
		await store.create(signal)
		await store.validate(signal)

		await using passages = new SearchCollection(sql, { table, ...passagesDefinition })
		let actual = await passages.describe(signal)
		expect(actual.primaryKey).toEqual(['documentId', 'chunkIndex'])
		expect(actual.columns.map((column) => column.name)).not.toContain('id')

		let id = 'guide#0'
		let chunks = [
			'one',
			'two',
			'three',
			'obsolete',
			...Array.from({ length: 9 }, (_, i) => 'part ' + i),
		]
		let first = await store.add({ id, chunks, createOnly: true }, signal)
		await store.add({ id: 'guide', text: 'unrelated' }, signal)
		await store.add({ id: 'guide#0#1', text: 'neighbor' }, signal)

		expect(await store.add({ id, chunks }, signal)).toEqual({ ...first, changed: false })
		expect(await store.search({ text: 'obsolete', limit: 5 }, signal)).toMatchObject([
			{ id, chunkIndex: 3 },
		])

		let edit = await store.get(id, signal)
		expect(edit?.version).toBe(first.version)
		expect(edit?.chunks).toEqual(chunks)

		let metadata = { language: 'en' }
		let update = await store.add(
			{ id, chunks: chunks.slice(0, 3), metadata, expectedVersion: first.version },
			signal
		)

		await expect(
			store.add({ id, text: 'stale', expectedVersion: edit!.version }, signal)
		).rejects.toBeInstanceOf(DocumentConflictError)

		expect(await store.get(id, signal)).toEqual({
			id,
			version: update.version,
			metadata,
			chunks: chunks.slice(0, 3),
		})
		expect(await store.search({ text: 'obsolete', limit: 5 }, signal)).toEqual([])
		expect(await passages.count({ filter: { documentId: id } }, signal)).toBe(3n)

		await store.add({ id, chunks: chunks.slice(0, 2), expectedVersion: update.version }, signal)
		expect(await store.search({ text: 'three', limit: 5 }, signal)).toEqual([])
		expect(await passages.count({ filter: { documentId: id } }, signal)).toBe(2n)

		expect(await store.delete(id, signal)).toBe(true)
		expect(await store.delete(id, signal)).toBe(false)
		expect(await store.get(id, signal)).toBeUndefined()
		expect(await store.search({ text: 'one', limit: 5 }, signal)).toEqual([])
		expect(await passages.count({ filter: { documentId: id } }, signal)).toBe(0n)
		expect(await store.get('guide', signal)).toMatchObject({ chunks: ['unrelated'] })
		expect(await store.get('guide#0#1', signal)).toMatchObject({ chunks: ['neighbor'] })
	}
)

test.runIf(main)(
	'document search checks the indexes for the requested mode before embedding',
	async ({ db: { sql, table }, signal }) => {
		let embedQuery = vi.fn(async () => [1, 0])
		let embedding = {
			model: 'fixture',
			dimensions: 2,
			embed: async () => [
				[1, 0],
				[0, 1],
			],
			embedQuery,
		}
		await using store = new DocumentStore(sql, { table, embedding })
		await store.create(signal)
		await store.add({ id: 'guide', chunks: ['backup', 'restore'] }, signal)

		let request = { text: 'backup', limit: 1 }
		await expect
			.soft(store.search({ ...request, mode: 'ann' }, signal))
			.rejects.toThrow(/semantic.*missing/)
		await expect
			.soft(store.search({ ...request, mode: 'hybrid' }, signal))
			.rejects.toThrow(/semantic.*missing/)
		expect.soft(embedQuery).not.toHaveBeenCalled()

		await store.createVectorIndex(signal)
		expect(await store.search({ ...request, mode: 'hybrid' }, signal)).toMatchObject([
			{ id: 'guide' },
		])

		await sql`ALTER TABLE ${sql.identifier(table)} DROP INDEX lexical`.signal(signal)
		await store.validate({ mode: 'ann' }, signal)
		embedQuery.mockClear()

		await expect
			.soft(store.search({ ...request, mode: 'hybrid' }, signal))
			.rejects.toThrow(/lexical.*missing/)
		expect.soft(embedQuery).not.toHaveBeenCalled()
		expect(await store.search({ ...request, mode: 'ann' }, signal)).toMatchObject([
			{ id: 'guide' },
		])
		expect(embedQuery).toHaveBeenCalledTimes(1)
	}
)

test.runIf(main)(
	'embedding uses no session and cannot overwrite a concurrent edit',
	async ({ db: { sql, table }, signal }) => {
		let calls = 0
		let entered = Promise.withResolvers<void>()
		let resume = Promise.withResolvers<void>()

		await using store = new DocumentStore(sql, {
			table,
			embedding: {
				model: 'fixture',
				dimensions: 2,
				embed: async (texts, operation) => {
					calls++

					if (texts[0] === 'slow') {
						entered.resolve()
						await abortable(operation, resume.promise)
					}

					return texts.map((text) => {
						return text === 'recovery' ? [1, 0] : [0, 1]
					})
				},

				embedQuery: async (text) => {
					return text === 'recover' ? [1, 0] : [0, 1]
				},
			},
		})

		await store.create(signal)
		await store.validate(signal)
		await store.validate({ mode: 'knn' }, signal)

		await expect(store.validate({ mode: 'ann' }, signal)).rejects.toThrow(/semantic.*missing/)
		await expect(store.validate({ mode: 'hybrid' }, signal)).rejects.toThrow(
			/semantic.*missing/
		)

		let id = 'manual'
		let chunks = ['overview', 'recovery']
		let passage = { id, chunkIndex: 1, text: 'recovery' }
		let pending = store.add({ id, text: 'slow' }, signal)

		try {
			await abortable(signal, Promise.race([entered.promise, pending]))
			await store.add({ id, chunks }, signal)
		} finally {
			resume.resolve()
		}

		await expect(pending).rejects.toBeInstanceOf(DocumentConflictError)
		expect((await store.add({ id, chunks }, signal)).changed).toBe(false)
		expect(calls).toBe(2)

		let hits = await store.search({ mode: 'knn', text: 'recover', limit: 1 }, signal)
		expect(hits).toMatchObject([{ ...passage, score: 1 }])
		expect(await store.get(id, signal)).toMatchObject({ chunks })

		await store.add({ id: 'other', chunks: ['snapshots', 'storage'] }, signal)
		await store.createVectorIndex(signal)
		await store.validate({ mode: 'ann' }, signal)
		await store.validate({ mode: 'hybrid' }, signal)

		let nearest = await store.search({ mode: 'ann', text: 'recover', limit: 1 }, signal)
		expect(nearest).toMatchObject([passage])

		let hybrid = await store.search({ mode: 'hybrid', text: 'recover', limit: 1 }, signal)
		expect(hybrid).toMatchObject([passage])
		expect(hybrid[0]).not.toHaveProperty('score')

		await sql`ALTER TABLE ${sql.identifier(table)} DROP INDEX lexical`.signal(signal)
		await store.validate({ mode: 'ann' }, signal)
		await expect(store.validate(signal)).rejects.toThrow(/lexical.*missing/)
		await expect(store.validate({ mode: 'hybrid' }, signal)).rejects.toThrow(/lexical.*missing/)
	}
)

test('an index cannot establish which embedding model produced the stored vectors', async ({
	db: { sql, table },
	signal,
}) => {
	let name = sql.identifier(table)
	await sql`CREATE TABLE ${name} (
		documentId Utf8 NOT NULL,
		version Utf8 NOT NULL,
		chunkIndex Uint32 NOT NULL,
		chunkCount Uint32 NOT NULL,
		text Utf8 NOT NULL,
		metadata Json NOT NULL,
		embedding String NOT NULL,
		PRIMARY KEY (documentId, chunkIndex)
	)`.signal(signal)

	await using external = new SearchCollection(sql, {
		table,
		primaryKey: passagesDefinition.primaryKey,
		fields: {
			...passageFields,
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
		indexes: {
			semantic: {
				kind: 'vector',
				field: 'embedding',
				similarity: 'cosine',
				levels: 1,
				clusters: 2,
			},
		},
	})

	expect(await external.validateVectors(signal)).toBe(false)
	let passage = { version: 'v1', chunkIndex: 0, chunkCount: 1, text: 'test', metadata: {} }
	await external.upsert(
		[
			{ ...passage, documentId: 'one', embedding: [1, 0] },
			{ ...passage, documentId: 'two', embedding: [0, 1] },
		],
		signal
	)
	await external.indexes.semantic.create(signal)
	await external.validate(signal)
	expect(await external.validateVectors(signal)).toBe(true)

	let calls = 0
	await using store = new DocumentStore(sql, {
		table,
		embedding: {
			model: 'v1',
			dimensions: 2,
			embed: async () => {
				calls++
				return [[1, 0]]
			},
		},
	})

	await expect(store.validate({ mode: 'knn' }, signal)).rejects.toThrow(/model.*attribute/i)
	await expect(store.add({ id: 'guide', text: 'backup' }, signal)).rejects.toThrow(
		/model.*attribute/i
	)
	await expect(store.search({ mode: 'knn', text: 'backup', limit: 1 }, signal)).rejects.toThrow(
		/model.*attribute/i
	)
	expect(calls).toBe(0)
})

test('mapped columns preserve logical keys and fields in retrieval and group writes', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields,
		columns: {
			id: 'article-id',
			title: 'article-title',
			language: 'article-lang',
			embedding: 'k',
		},
		indexes: { semantic: { ...semantic, name: 'actual_vector' } },
	})

	await docs.create(signal)
	await docs.upsert(articles, signal)
	await docs.create({ ifNotExists: true }, signal)
	await docs.patch(2n, { title: 'renamed' }, signal)

	let [rows] = await sql`
		SELECT \`article-title\` AS title FROM ${sql.identifier(table)} WHERE \`article-id\` = 2
	`.signal(signal)
	expect(rows).toEqual([{ title: 'renamed' }])

	await docs.createIndex('semantic', signal)
	await docs.validate(signal)

	let actual = await docs.describe(signal)
	expect(actual.primaryKey).toEqual(['article-id'])
	expect(actual.indexes[0]?.name).toBe('actual_vector')
	expect(actual.indexes[0]?.columns).toEqual(['article-lang', 'k'])

	let request = {
		vector: [1, 0, 0],
		prefix: { language: 'ru' },
		searchTopSize: 2,
		fields: ['title'],
		limit: 1,
	} as const

	let hits = await docs.ann(request, signal)
	expect(hits[0]).toMatchObject({ key: 2n, fields: { title: 'renamed' } })

	let diverse = await docs.ann({ ...request, mmr: { fetchK: 3 } }, signal)
	expect(diverse).toEqual(hits)

	let filter = { language: 'ru' }
	let replacement = { ...articles[1]!, id: 6n, title: 'replacement' }

	expect(await docs.replaceWhere({ filter, records: [replacement], maxRows: 4 }, signal)).toBe(3)
	expect(await docs.get([2n, 6n], { fields: ['title'] }, signal)).toEqual([
		{ id: 6n, title: 'replacement' },
	])

	await docs.delete([6n], signal)
	expect(await docs.count({ filter }, signal)).toBe(0n)
	expect(await docs.count(signal)).toBe(2n)
})

test('new vector tables reject a different codec, dimension or model before index creation', async ({
	db: { sql, table },
	signal,
}) => {
	let embedding = { vector: Float32Vector, dimensions: 2, model: 'en-v1' }
	let definition = {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), embedding },
	} as const
	await using first = new SearchCollection(sql, definition)
	await first.create(signal)

	await using wrong = new SearchCollection(sql, {
		...definition,
		fields: { ...definition.fields, embedding: { ...embedding, dimensions: 3 } },
	})
	let invalid = { id: 'mismatch', embedding: [1, 0, 0] }
	await expect(wrong.upsert([invalid], signal)).rejects.toThrow(/3-dimensional/)
	await expect(wrong.import([invalid], signal)).rejects.toMatchObject({ completed: 0 })
	await expect(wrong.patch('mismatch', { embedding: invalid.embedding }, signal)).rejects.toThrow(
		/3-dimensional/
	)
	await expect(wrong.prepareUpsert([invalid])(signal)).rejects.toThrow(/3-dimensional/)
	await expect(
		sql.begin({ signal }, async (tx) => wrong.withTransaction(tx).upsert([invalid]))
	).rejects.toMatchObject({
		cause: expect.objectContaining({ message: expect.stringMatching(/3-dimensional/) }),
	})
	expect(await first.count(signal)).toBe(0n)

	await using other = new SearchCollection(sql, definition)
	expect(await other.validateVectors(signal)).toBe(true)
	await expect(other.create(signal)).rejects.toThrow(/already exists|ALREADY_EXISTS/)

	let cases = [
		{ ...embedding, dimensions: 3 },
		{ ...embedding, model: 'en-v2' },
		{ vector: embedding.vector, dimensions: embedding.dimensions },
		{ ...embedding, vector: Int8Vector },
	]

	await Promise.all(
		cases.map(async (spec) => {
			await using incompatible = new SearchCollection(sql, {
				...definition,
				fields: { ...definition.fields, embedding: spec },
			})

			await expect(incompatible.validate(signal)).rejects.toThrow(
				/dimensional|model mismatch/
			)
		})
	)
})

test.runIf(main)(
	'a writer reopening a document table checks the stored model before embedding',
	async ({ db: { sql, table }, signal }) => {
		let calls = 0
		let embedding = {
			model: 'v1',
			dimensions: 2,
			embed: async () => {
				calls++
				return [[1, 0]]
			},
		}
		await using original = new DocumentStore(sql, { table, embedding })
		await original.create(signal)
		let first = await original.add({ id: 'doc', text: 'guide', createOnly: true }, signal)

		await using writer = new DocumentStore(sql, {
			table,
			embedding: { ...embedding, dimensions: 3 },
		})
		await expect(writer.validate({ mode: 'knn' }, signal)).rejects.toThrow(/3-dimensional/)
		await expect(writer.add({ id: 'doc', text: 'changed' }, signal)).rejects.toThrow(
			/3-dimensional/
		)

		await using other = new DocumentStore(sql, {
			table,
			embedding: { ...embedding, model: 'v2' },
		})
		await expect(other.add({ id: 'doc', text: 'changed' }, signal)).rejects.toThrow(
			/model mismatch/
		)
		expect(calls).toBe(1)
		expect(await original.get('doc', signal)).toMatchObject({
			version: first.version,
			chunks: ['guide'],
		})
	}
)

test('group writes reject a composite primary key before deleting matching IDs', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), team: new Utf8Type() },
	})
	let filter = { team: 'A' }
	let request = { filter, maxRows: 1, records: [{ id: 'one', team: 'A' }] }

	await sql`CREATE TABLE ${sql.identifier(table)} (team Utf8 NOT NULL, id Utf8 NOT NULL, PRIMARY KEY(team, id))`.signal(
		signal
	)
	await sql`UPSERT INTO ${sql.identifier(table)} (team,id) VALUES ('A','one'),('B','one')`.signal(
		signal
	)

	await expect(docs.deleteWhere({ filter, maxRows: 1 }, signal)).rejects.toThrow(/primary key/)
	await expect(docs.replaceWhere(request, signal)).rejects.toThrow(/primary key/)
	expect(await docs.count(signal)).toBe(2n)
})

test.runIf(main)(
	'snapshot isolation cannot mix two replacements of a single group',
	async ({ db: { sql, table }, signal }) => {
		await using docs = new SearchCollection(sql, {
			table,
			primaryKey: ['id'],
			fields: { id: new Utf8Type(), team: new Utf8Type() },
		})
		await docs.create(signal)
		let filter = { team: 'A' }
		let input = { filter, maxRows: 1, records: [{ id: 'one', team: 'A' }] }

		await sql.begin({ signal, isolation: 'snapshotReadWrite' }, async (tx) => {
			let bound = docs.withTransaction(tx)
			await expect(bound.replaceWhere(input)).rejects.toThrow(/serializable/)
			await expect(bound.deleteWhere({ filter, maxRows: 1 })).rejects.toThrow(/serializable/)
		})

		await sql.begin({ signal }, async (tx) => {
			await docs.withTransaction(tx).replaceWhere(input)
		})

		expect(await docs.count(signal)).toBe(1n)
	}
)
