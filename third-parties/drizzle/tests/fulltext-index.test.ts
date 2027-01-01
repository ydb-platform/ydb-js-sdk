import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createIndex,
	createTable,
	fulltextIndex,
	indexView,
	text,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('both inline plain and separately built relevance indexes serve YQL reads', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let name = 'ft_' + crypto.randomUUID().replaceAll('-', '')
	let fields = { id: uint64().primaryKey(), body: text('contents').notNull(), title: text() }
	let docs = ydbTable(name, fields, (t) => [
		fulltextIndex('plain', { mode: 'plain' }).on(t.body).cover(t.title),
	])
	let ranked = ydbTable(name, fields, (t) => [
		fulltextIndex('ranked', { stemming: 'english' }).on(t.body),
	])
	await db.execute(createTable(docs), { signal })
	try {
		await db
			.insert(docs)
			.values({ id: 1n, body: 'DATABASES', title: 'Intro' })
			.execute({ signal })
		expect(
			await db.execute(
				sql`SELECT title FROM ${indexView(docs, 'plain')} WHERE FulltextMatch(contents, ${'databases'})`,
				{ signal }
			)
		).toEqual([{ title: 'Intro' }])
		await db.execute(createIndex(ranked, 'ranked'), { signal })
		expect(
			await db.execute(
				sql`SELECT id FROM ${indexView(ranked, 'ranked')} WHERE FulltextScore(contents, ${'database'}) > 0`,
				{ signal }
			)
		).toEqual([{ id: 1n }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})

test.runIf(process.env.YDB_TEST_SEARCH_EXTENSIONS === '1')(
	'prefixed full-text indexes require the selected group',
	async ({ signal }) => {
		await using db = drizzle(inject('connectionString'))
		let docs = ydbTable(
			'ft_group_' + crypto.randomUUID().replaceAll('-', ''),
			{
				id: uint64().primaryKey(),
				tenant: uint64().notNull(),
				body: text().notNull(),
			},
			(t) => [fulltextIndex('by_group').on(t.tenant, t.body)]
		)
		await db.execute(createTable(docs), { signal })
		try {
			await db
				.insert(docs)
				.values([
					{ id: 1n, tenant: 1n, body: 'abc' },
					{ id: 2n, tenant: 2n, body: 'abc' },
				])
				.execute({ signal })
			expect(
				await db.execute(
					sql`SELECT id FROM ${indexView(docs, 'by_group')} WHERE tenant=1ul AND FulltextScore(body,${'abc'}) > 0`,
					{ signal }
				)
			).toEqual([{ id: 1n }])
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
		}
	}
)
