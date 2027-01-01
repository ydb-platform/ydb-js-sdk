import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createIndex,
	createTable,
	fulltextIndex,
	fulltextScore,
	hybridRank,
	knnCosineDistance,
	text,
	uint64,
	vector,
	vectorIndex,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test.runIf(process.env.YDB_TEST_SEARCH_EXTENSIONS === '1')(
	'native RRF combines independent lexical and vector candidates and respects weights',
	async ({ signal }) => {
		await using db = drizzle(inject('connectionString'))
		let docs = ydbTable(
			'ft_hybrid_' + crypto.randomUUID().replaceAll('-', ''),
			{
				id: uint64().primaryKey(),
				body: text().notNull(),
				embedding: vector('emb', { type: 'float', dimensions: 2 }).notNull(),
			},
			(t) => [
				fulltextIndex('by_body').on(t.body),
				vectorIndex('by_vector', { distance: 'cosine', levels: 1, clusters: 2 }).on(
					t.embedding
				),
			]
		)
		await db.execute(createTable(docs, { indexes: false }), { signal })
		try {
			await db.execute(createIndex(docs, 'by_body'), { signal })
			await db.execute(createIndex(docs, 'by_vector'), { signal })
			await db
				.insert(docs)
				.values([
					{ id: 1n, body: 'database', embedding: new Float32Array([0, 1]) },
					{ id: 2n, body: 'other', embedding: new Float32Array([1, 0]) },
					{ id: 3n, body: 'unrelated', embedding: new Float32Array([0.5, 0.5]) },
				])
				.execute({ signal })
			let lexical = fulltextScore(docs.body, 'database')
			let semantic = knnCosineDistance(docs.embedding, new Float32Array([1, 0]))
			let candidates = { text: 1, vector: 1 }
			let byText = hybridRank(lexical, semantic, {
				candidates,
				weights: { text: 2, vector: 1 },
			})
			let byVector = hybridRank(lexical, semantic, {
				candidates,
				weights: { text: 1, vector: 2 },
				indexes: { text: 'by_body', vector: 'by_vector' },
				k: 60,
			})
			let list = (rank: typeof byText) =>
				db.select({ id: docs.id }).from(docs).orderBy(rank).limit(2).execute({ signal })
			expect(await list(byText)).toEqual([{ id: 1n }, { id: 2n }])
			expect(await list(byVector)).toEqual([{ id: 2n }, { id: 1n }])
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
		}
	}
)
