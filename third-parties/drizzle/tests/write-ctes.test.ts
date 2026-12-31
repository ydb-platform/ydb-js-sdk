import { eq, inArray, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('named queries scope INSERT, UPDATE and DELETE to the selected rows', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let live = ydbTable('live_' + suffix, { id: int32().primaryKey(), status: text().notNull() })
	let archive = ydbTable('archive_' + suffix, {
		id: int32().primaryKey(),
		status: text().notNull(),
	})
	try {
		await Promise.all([live, archive].map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(live)
			.values([
				{ id: 1, status: 'done' },
				{ id: 2, status: 'open' },
			])
			.execute({ signal })
		let done = db.$with('done').as(db.select().from(live).where(eq(live.status, 'done')))
		let ids = db.$with('ids').as(db.select({ id: done.id }).from(done))
		let copy = await db
			.with(done)
			.insert(archive)
			.select((qb) => qb.select().from(done))
			.returning()
			.execute({ signal })
		expect(copy).toEqual([{ id: 1, status: 'done' }])
		let status = sql`Unwrap((SELECT status FROM ${done}))`
		let row = { id: 3, status }
		await db.with(done).upsert(archive).values(row).execute({ signal })
		expect(
			await db.with(done).replace(archive).values(row).returning().execute({ signal })
		).toEqual([{ id: 3, status: 'done' }])
		expect(() =>
			db
				.with(done)
				.delete(archive)
				.where(inArray(archive.id, db.with(done).select({ id: done.id }).from(done)))
		).toThrow(/outer write/u)
		let changed = await db
			.with(done, ids)
			.update(archive)
			.set({ status: 'copied' })
			.where(inArray(archive.id, db.select().from(ids)))
			.returning()
			.execute({ signal })
		expect(changed).toEqual([{ id: 1, status: 'copied' }])
		let removed = await db.transaction(
			async (tx) =>
				tx
					.with(done)
					.delete(live)
					.where(inArray(live.id, tx.select({ id: done.id }).from(done)))
					.returning(),
			{ signal }
		)
		expect(removed).toEqual(copy)
		expect(await db.select().from(live).execute({ signal })).toEqual([
			{ id: 2, status: 'open' },
		])
		expect(() =>
			db
				.with(ids)
				.delete(live)
				.where(inArray(live.id, db.select().from(ids)))
		).toThrow(/Missing with/u)
	} finally {
		await Promise.all(
			[live, archive].map((t) =>
				db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 })
			)
		)
	}
})
