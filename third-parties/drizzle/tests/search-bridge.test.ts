import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

test.runIf(process.env.YDB_TEST_SEARCH_COLLECTION === '1')(
	'search a Drizzle-managed table with the installed Search peer and the same client',
	async ({ signal }) => {
		// Exercise the installed peers together so QueryClient has one runtime identity.
		let { drizzle } = await import('@ydbjs/drizzle')
		let {
			createIndex,
			createTable,
			fulltextIndex,
			text,
			uint64,
			vector,
			vectorIndex,
			ydbTable,
		} = await import('@ydbjs/drizzle/core')
		let { searchCollection } = await import('@ydbjs/drizzle/search')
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
			expect(search).not.toHaveProperty('delete')
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${articles}`, { timeout: 5000 })
		}
	}
)

test('incompatible Query packages fail before a separate Search pool can be opened', async () => {
	let interop = await import('@ydbjs/query/interop')
	if (Object.hasOwn(interop, 'compileFragment')) return
	let { drizzle } = await import('../src/index.ts')
	let { fulltextIndex, text, ydbTable } = await import('../src/core.ts')
	let { searchCollection } = await import('../src/search.ts')
	let docs = ydbTable('docs', { id: text().primaryKey(), body: text() }, (t) => [
		fulltextIndex('ranked').on(t.body),
	])
	await using db = drizzle(inject('connectionString'))
	expect(() => searchCollection(db, docs)).toThrow(/compileFragment/u)
	expect(db.$client.closed).toBe(false)
})
