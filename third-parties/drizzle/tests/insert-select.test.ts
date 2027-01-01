import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { boolean, createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('write a filtered SELECT under different target names without materializing the source', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let source = ydbTable('staging_' + suffix, {
		id: int32().primaryKey(),
		label: text('incoming_name').notNull(),
	})
	let archive = ydbTable('archive_' + suffix, {
		id: int32('archive_id').primaryKey(),
		title: text('display_name').notNull(),
		active: boolean().notNull().default(true),
	})
	try {
		await Promise.all([source, archive].map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(source)
			.values([
				{ id: 1, label: 'Ada' },
				{ id: 2, label: 'Bob' },
			])
			.execute({ signal })
		let from = db
			.select({ title: source.label.as('id'), id: source.id.as('title') })
			.from(source)
			.where(eq(source.id, 1))
		let copy = db.insert(archive).select(from).returning()
		expect(await copy.execute({ signal })).toEqual([{ id: 1, title: 'Ada', active: true }])
		let empty = await db
			.insert(archive)
			.select((qb) =>
				qb
					.select({ id: source.id, title: source.label })
					.from(source)
					.where(eq(source.id, 0))
			)
			.returning()
			.execute({ signal })
		expect(empty).toEqual([])
		await db.transaction(
			async (tx) => {
				let all = tx.select({ id: source.id, title: source.label }).from(source)
				let ids = await tx.upsert(archive).select(all).returning({ key: archive.id })
				expect(ids.map((r) => r.key).sort()).toEqual([1, 2])
			},
			{ signal }
		)
		await db
			.replace(archive)
			.select(
				db
					.select({ id: source.id, title: source.label, active: sql<boolean>`false` })
					.from(source)
			)
			.execute({ signal })
		expect(await db.select().from(archive).orderBy(archive.id).execute({ signal })).toEqual([
			{ id: 1, title: 'Ada', active: false },
			{ id: 2, title: 'Bob', active: false },
		])
	} finally {
		await Promise.all(
			[source, archive].map((t) =>
				db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 })
			)
		)
	}
})
