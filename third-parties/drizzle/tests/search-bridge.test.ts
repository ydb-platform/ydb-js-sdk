import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import {
	createIndex,
	createTable,
	fulltextIndex,
	text,
	uint64,
	vector,
	vectorIndex,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'
import { searchCollection } from '../src/search.ts'

test('BM25 borrows the Drizzle client and enforces search filters', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let docs = ydbTable(
		'drizzle_bm25_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: uint64('doc_id').primaryKey(),
			title: text().notNull(),
			body: text('contents').notNull(),
		},
		(t) => [fulltextIndex('ranked').on(t.body)]
	)
	await db.execute(createTable(docs, { indexes: false }), { signal })
	try {
		await db
			.insert(docs)
			.values([
				{ id: 1n, title: 'A', body: 'database' },
				{ id: 2n, title: 'B', body: 'database' },
			])
			.execute({ signal })
		await db.execute(createIndex(docs, 'ranked'), { signal })
		{
			await using search = searchCollection(db, docs)
			let request = { text: 'database', limit: 2, fields: ['title'] } as const
			let hits = await search.fulltext({ ...request, filter: { title: 'B' } }, signal)
			expect(hits.map((hit) => hit.key)).toEqual([2n])
			expect(hits[0]!.fields).toEqual({ title: 'B' })
			expect(search).not.toHaveProperty('delete')

			// @ts-expect-error YDB can ignore BM25 predicates on a single integer key.
			let unsafe = search.fulltext({ ...request, filter: { id: 1n } }, signal)
			await expect(unsafe).rejects.toThrow(/KIKIMR-28605/u)
		}
		expect(await db.select().from(docs).execute({ signal })).toHaveLength(2)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})

test.runIf(process.env.YDB_TEST_SEARCH_EXTENSIONS === '1')(
	'search a Drizzle-managed table with the installed Search peer and the same client',
	async ({ signal }) => {
		await using db = drizzle(inject('connectionString'))
		let articles = ydbTable(
			'drizzle_search_' + crypto.randomUUID().replaceAll('-', ''),
			{
				id: uint64('doc_id').primaryKey(),
				teamId: uint64('team_id').notNull(),
				title: text('headline').notNull(),
				body: text('contents').notNull(),
				embedding: vector('emb', { dimensions: 2, type: 'float' }).notNull(),
			},
			(t) => [
				fulltextIndex('by_body').on(t.teamId, t.body),
				vectorIndex('by_embedding', { distance: 'cosine', clusters: 2, levels: 1 }).on(
					t.teamId,
					t.embedding
				),
			]
		)
		await db.execute(createTable(articles, { indexes: false }), { signal })
		try {
			await db
				.insert(articles)
				.values(
					[1n, 2n, 3n, 4n, 5n, 6n].map((id) => ({
						id,
						teamId: id <= 4n ? 1n : 2n,
						title: 'Title' + id,
						body: id === 1n || id === 5n ? 'База данных' : 'инструкция',
						embedding: new Float32Array([1, id === 1n ? 0 : 1]),
					}))
				)
				.execute({ signal })
			await db.execute(createIndex(articles, 'by_body'), { signal })
			await db.execute(createIndex(articles, 'by_embedding'), { signal })
			await using search = searchCollection(db, articles)
			let options = { prefix: { teamId: 1n }, fields: ['title'], limit: 2 } as const
			let semantic = { ...options, vector: [1, 0], searchTopSize: 2 }
			let lexical = await search.fulltext({ ...options, text: 'база' }, signal)
			let nearest = await search.ann(semantic, signal)
			let both = await search.hybrid(
				{ ...semantic, text: 'база', candidates: { text: 1, vector: 1 } },
				signal
			)
			expect(lexical.map((r) => r.key)).toEqual([1n])
			for (let hits of [lexical, nearest, both]) {
				expect(hits[0]!.fields).toEqual({ title: 'Title1' })
				expect(hits.every((x) => x.key <= 4n)).toBe(true)
			}
			expect(both[0]).not.toHaveProperty('score')
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${articles}`, { timeout: 5000 })
		}
	}
)
