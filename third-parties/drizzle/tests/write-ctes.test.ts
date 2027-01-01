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
		).toThrow(/outer query/u)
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

test('a same-named table cannot silently replace a CTE inside a write', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let name = 'shadow_' + suffix
	let rows = ydbTable('rows_' + suffix, { id: int32().primaryKey(), status: text().notNull() })
	let physical = ydbTable(name, { id: int32().primaryKey() })
	try {
		await Promise.all([rows, physical].map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(rows)
			.values([
				{ id: 1, status: 'keep' },
				{ id: 2, status: 'target' },
			])
			.execute({ signal })
		await db.insert(physical).values({ id: 1 }).execute({ signal })
		let chosen = db.$with(name).as(db.select({ id: rows.id }).from(rows).where(eq(rows.id, 2)))
		let condition = sql`${rows.id} IN (SELECT id FROM ${chosen})`
		expect(() => db.delete(rows).where(condition)).toThrow(/Missing with/u)
		let other = db.$with(name).as(db.select({ id: rows.id }).from(rows).where(eq(rows.id, 1)))
		let nested = db.select().from(chosen).as('nested')
		let nestedCondition = sql`${rows.id} IN (SELECT id FROM ${nested})`
		expect(() => db.with(other).delete(rows).where(nestedCondition)).toThrow(/Missing with/u)
		expect(() => db.delete(rows).where(nestedCondition)).toThrow(/Missing with/u)

		let late = sql`false`
		let missing = db.delete(rows).where(late).returning()
		let bound = db.with(chosen).update(rows).set({ status: 'match' }).where(late).returning()
		late.append(sql` OR ${condition}`)
		await expect(missing.execute({ signal })).rejects.toThrow(/Missing with/u)
		expect(await bound.execute({ signal })).toEqual([{ id: 2, status: 'match' }])

		let inner = sql`false`
		let dynamic = db.$with('dynamic').as(db.select({ id: rows.id }).from(rows).where(inner))
		let deletion = db
			.with(dynamic)
			.delete(rows)
			.where(sql`${rows.id} IN (SELECT id FROM ${dynamic})`)
		inner.append(sql` OR ${eq(rows.id.as('id'), 1)}`)
		expect(() => deletion.toSQL()).toThrow(/SELECT alias/u)

		let id = sql`0`
		let copy = db.with(chosen).upsert(rows).values({ id, status: 'copied' }).returning()
		id.append(sql` + Unwrap((SELECT id FROM ${chosen}))`)
		expect(await copy.execute({ signal })).toEqual([{ id: 2, status: 'copied' }])

		let sub = db.select({ id: rows.id }).from(rows).where(condition)
		let picked = db.$with('picked').as(sub)
		expect(() =>
			db
				.with(picked)
				.delete(rows)
				.where(inArray(rows.id, db.select().from(picked)))
		).toThrow(/Missing with/u)
		let updates = await db
			.with(chosen)
			.update(rows)
			.set({ status: 'updated' })
			.where(inArray(rows.id, sub))
			.returning()
			.execute({ signal })
		expect(updates).toEqual([{ id: 2, status: 'updated' }])
		let removed = await db
			.with(chosen, picked)
			.delete(rows)
			.where(inArray(rows.id, db.select().from(picked)))
			.returning()
			.execute({ signal })
		expect(removed).toEqual(updates)
		let skipped = await db
			.with(chosen)
			.delete(rows)
			.where(nestedCondition)
			.returning()
			.execute({ signal })
		expect(skipped).toEqual([])
		expect(await db.select().from(rows).execute({ signal })).toEqual([
			{ id: 1, status: 'keep' },
		])
	} finally {
		await Promise.all(
			[rows, physical].map((t) =>
				db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 })
			)
		)
	}
})
