import { test as base, expect } from 'vitest'

import { SearchCollection } from '@ydbjs/search'
import { Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

let documents = {
	fields: {
		documentId: new Uint64Type(),
		tenantId: new Utf8Type(),
		title: new Utf8Type(),
		embedding: { vector: Float32Vector, dimensions: 2 },
	},
	primaryKey: ['tenantId', 'documentId'],
	columns: {
		tenantId: 'tenant-id',
		documentId: 'document-id',
		title: 'doc-title',
		embedding: 'k',
	},
} as const

let rows = [
	{ tenantId: 'east', documentId: 42n, title: 'storage', embedding: [1, 0] },
	{ tenantId: 'west', documentId: 42n, title: 'storage systems', embedding: [1, 0] },
	{ tenantId: 'east', documentId: 51n, title: 'query', embedding: [0, 1] },
	{ tenantId: 'west', documentId: 41n, title: 'query language', embedding: [0, 1] },
]

test('MMR breaks ties in primary key order and looks up winners by the entire key', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		...documents,
	})

	await docs.create(signal)
	await docs.upsert(rows, signal)

	let request = {
		field: 'embedding',
		vector: [1, 0],
		similarity: 'cosine',
		limit: 4,
		mmr: { fetchK: 4, lambda: 1 },
	} as const

	let hits = await docs.knn({ ...request, fields: ['title'] }, signal)
	expect(hits).toEqual(
		rows.map(({ tenantId, documentId, title, embedding }) => ({
			key: { tenantId, documentId },
			fields: { title },
			score: embedding[0],
		}))
	)

	let keys = await docs.knn({ ...request, fields: [] }, signal)
	expect(keys).toEqual(hits.map(({ key, score }) => ({ key, score, fields: {} })))
})

test.runIf(process.env.YDB_SEARCH_HYBRID === '1')(
	'named vector and text indexes share a primary key prefix with hybrid search',
	async ({ db: { sql, table }, signal }) => {
		await using docs = new SearchCollection(sql, {
			table,
			...documents,
			indexes: {
				allTitles: { kind: 'fulltext', field: 'title' },
				allVectors: { kind: 'vector', field: 'embedding', similarity: 'cosine' },
				titles: { kind: 'fulltext', field: 'title', prefix: ['tenantId'], name: 'lexical' },
				nearby: {
					kind: 'vector',
					field: 'embedding',
					prefix: ['tenantId'],
					name: 'semantic',
					similarity: 'cosine',
					levels: 1,
					clusters: 2,
				},
			},
		})

		await docs.create(signal)
		await docs.upsert(rows, signal)
		await docs.indexes.titles.create(signal)
		await docs.indexes.nearby.create(signal)
		await docs.validate({ indexes: ['titles', 'nearby'] }, signal)

		let prefix = { tenantId: 'east' }
		let request = {
			prefix,
			vector: [1, 0],
			searchTopSize: 2,
			fields: ['title'],
			limit: 2,
		} as const
		let nearest = { key: { ...prefix, documentId: 42n }, fields: { title: 'storage' } }
		let matching = { key: { ...prefix, documentId: 51n }, fields: { title: 'query' } }

		let similar = await docs.indexes.nearby.search(request, signal)
		expect(similar).toEqual([
			{ ...nearest, score: 1 },
			{ ...matching, score: 0 },
		])

		let text = 'query'
		let hits = await docs.indexes.titles.search(
			{ prefix, text, fields: ['title'], limit: 2 },
			signal
		)
		expect(hits).toEqual([{ ...matching, score: expect.any(Number) }])

		let hybrid = {
			...request,
			text,
			indexes: { text: 'titles', vector: 'nearby' },
			candidates: { text: 1, vector: 1 },
		} as const
		let ranked = await docs.hybrid({ ...hybrid, mmr: { fetchK: 2 } }, signal)
		expect(ranked).toEqual([nearest, matching])

		let filtered = await docs.hybrid(
			{ ...hybrid, candidateFilter: { documentId: 51n } },
			signal
		)
		expect(filtered).toEqual([matching])
	}
)

test.runIf(process.env.YDB_SEARCH_HYBRID === '1')(
	'BM25 accepts non-key ranges and hybrid accepts equality on a mapped integer key',
	async ({ db: { sql, table }, signal }) => {
		await using docs = new SearchCollection(sql, {
			table,
			primaryKey: ['articleId'],
			columns: { articleId: 'article_number' },
			fields: {
				articleId: new Uint64Type(),
				price: new Uint64Type(),
				title: new Utf8Type(),
				embedding: { vector: Float32Vector, dimensions: 2 },
			},
			indexes: {
				titles: { kind: 'fulltext', field: 'title' },
				nearby: {
					kind: 'vector',
					field: 'embedding',
					similarity: 'cosine',
					levels: 1,
					clusters: 2,
				},
			},
		})

		await docs.create(signal)
		await docs.upsert(
			[1n, 2n, 3n, 4n].map((articleId) => ({
				articleId,
				title: 'backup guide',
				price: articleId,
				embedding: [1, Number(articleId)],
			})),
			signal
		)

		await docs.indexes.titles.create(signal)
		await docs.indexes.nearby.create(signal)

		let request = { text: 'backup', limit: 5 }
		let filter = { price: { gte: 3n } }
		let matches = await docs.fulltext({ ...request, filter }, signal)
		expect(matches.map((hit) => hit.key).sort()).toEqual([3n, 4n])

		let candidateFilter = { $or: [{ articleId: 2n }, { articleId: 3n }] }
		let results = await docs.hybrid({ ...request, vector: [1, 0], candidateFilter }, signal)
		expect(results.map((hit) => hit.key).sort()).toEqual([2n, 3n])
	}
)
