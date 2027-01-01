import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createIndex,
	createTable,
	index,
	indexView,
	knnCosineDistance,
	text,
	uint64,
	uniqueIndex,
	vector,
	vectorIndex,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('secondary index VIEW reads stored columns and a unique index rejects duplicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let people = ydbTable(
		'drizzle_indexes_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: uint64().primaryKey(),
			nick: text(),
			email: text('work_email'),
		},
		(t) => [index('by_nick').on(t.nick).cover(t.email), uniqueIndex('by_email').on(t.email)]
	)
	await db.execute(createTable(people), { signal })
	try {
		let row = { id: 1n, nick: 'Ada', email: 'ada@example.org' }
		await db.insert(people).values(row).execute({ signal })
		await expect(
			db
				.insert(people)
				.values({ ...row, id: 2n })
				.execute({ signal })
		).rejects.toThrow(/PRECONDITION_FAILED.*existing key/iu)
		let rows = await db.execute(
			sql`SELECT work_email FROM ${indexView(people, 'by_nick')} WHERE nick = ${row.nick}`,
			{ signal }
		)
		expect(rows).toEqual([{ work_email: row.email }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${people}`, { timeout: 5000 })
	}
})

test('a separately built K-means index finds the nearest packed vector', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let docs = ydbTable(
		'drizzle_vectors_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: uint64().primaryKey(),
			embedding: vector('emb', { type: 'float', dimensions: 2 }),
		},
		(t) => [
			vectorIndex('by_embedding', { distance: 'cosine', clusters: 2, levels: 1 }).on(
				t.embedding
			),
		]
	)
	expect(() => createTable(docs)).toThrow(/createIndex/u)
	await db.execute(createTable(docs, { indexes: false }), { signal })
	try {
		await db.execute(createIndex(docs, 'by_embedding'), { signal })
		let points = Array.from({ length: 8 }, (_, i) => ({
			id: BigInt(i),
			embedding: new Float32Array([8 - i, i]),
		}))
		await db.insert(docs).values(points).execute({ signal })
		let distance = knnCosineDistance(docs.embedding, new Float32Array([1, 0]))
		let rows = await db.execute(
			sql`SELECT id, ${distance} AS score FROM ${indexView(docs, 'by_embedding')} ORDER BY ${distance} LIMIT 1`,
			{ signal }
		)
		expect(rows).toEqual([{ id: 0n, score: 0 }])
		expect(await db.select().from(docs).orderBy(docs.id).execute({ signal })).toEqual(points)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})
