import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createTable,
	fulltextIndex,
	fulltextMatch,
	fulltextScore,
	indexView,
	text,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('full-text search binds one query for projection, match and BM25 ranking', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let docs = ydbTable(
		'ft_rank_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: uint64().primaryKey(),
			body: text('contents').notNull(),
			tenant: uint64().notNull(),
		},
		(t) => [fulltextIndex('ranked').on(t.body)]
	)
	await db.execute(createTable(docs), { signal })
	try {
		await db
			.insert(docs)
			.values([
				{ id: 1n, body: 'backup guide', tenant: 1n },
				{ id: 2n, body: 'backup backup', tenant: 1n },
				{ id: 3n, body: 'backup recovery', tenant: 2n },
				{ id: 4n, body: 'monitoring logs', tenant: 1n },
			])
			.execute({ signal })
		let from = indexView(docs, 'ranked')
		let score = fulltextScore(docs.body, 'BACKUP', { k1: 1.2, b: 0.75 })
		let query = db
			.select({ id: docs.id, score })
			.from(from)
			.where(and(score.matches(), eq(docs.tenant, 1n)))
			.orderBy(desc(score))
			.limit(2)
		expect(query.toSQL().params).toHaveLength(3)
		let rows = await query.execute({ signal })
		expect(rows.map((row) => row.id)).toEqual([2n, 1n])
		expect(rows[0]!.score).toBeGreaterThan(rows[1]!.score)
		let byAlias = await db
			.select({ id: docs.id, rank: score.as('bm25') })
			.from(from)
			.where(gt(score, 0))
			.orderBy(({ rank }) => desc(rank))
			.limit(1)
			.execute({ signal })
		expect(byAlias).toEqual([{ id: 2n, rank: rows[0]!.score }])
		let match = fulltextMatch(docs.body, 'guide logs', {
			defaultOperator: 'or',
			minimumShouldMatch: 1,
		})
		let matches = await db
			.select({ id: docs.id, match })
			.from(from)
			.where(match)
			.orderBy(docs.id)
			.execute({ signal })
		expect(matches).toEqual([
			{ id: 1n, match: true },
			{ id: 4n, match: true },
		])
		expect(() =>
			db
				.select({ id: docs.id, score })
				.from(from)
				.where(and(score.matches(), eq(docs.id, 1n)))
		).toThrow(/integer primary key/u)

		let where = score.matches()
		let guarded = db
			.select({ id: docs.id, score })
			.from(from)
			.where(where)
			.orderBy(desc(score))
			.limit(2)
		let nested = db.select().from(guarded.as('hits'))
		where.append(sql` AND ${inArray(docs.id, [2n, 3n])}`)
		expect(() => nested.toSQL()).toThrow(/integer primary key/u)
		await expect(guarded.execute({ signal })).rejects.toThrow(/integer primary key/u)

		let allowed = db.$with('allowed').as(db.select({ tenant: docs.tenant }).from(docs))
		let scoped = and(score.matches(), inArray(docs.tenant, db.select().from(allowed)))
		expect(() => db.select().from(from).where(scoped).toSQL()).toThrow(/Missing with/u)
		expect(() => db.with(allowed).select().from(from).where(scoped).toSQL()).not.toThrow()
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})
