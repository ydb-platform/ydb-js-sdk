import { eq, inArray, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('embedded SELECTs bind named sources by identity before rendering SQL', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let items = ydbTable('items_' + suffix, { id: int32().primaryKey() })
	let name = 'chosen_' + suffix
	let physical = ydbTable(name, { id: int32().primaryKey() })
	let tables = [items, physical]
	try {
		await Promise.all(tables.map((table) => db.execute(createTable(table), { signal })))
		await db
			.insert(items)
			.values([{ id: 1 }, { id: 2 }])
			.execute({ signal })
		await db.insert(physical).values({ id: 2 }).execute({ signal })

		let one = db.$with(name).as(db.select().from(items).where(eq(items.id, 1)))
		let two = db.$with(name).as(db.select().from(items).where(eq(items.id, 2)))
		let direct = sql`${items.id} IN (SELECT id FROM ${one})`
		let subset = db.select().from(one).as('subset')
		let nested = sql`${items.id} IN (SELECT id FROM ${subset})`
		let typed = inArray(items.id, db.select().from(one))

		await expect(db.execute(sql`SELECT id FROM ${one}`, { signal })).rejects.toThrow(
			/Missing with/u
		)
		let bound = db
			.with(one)
			.select({ id: subset.id.as('id') })
			.from(subset)
		expect(await db.execute(bound.getSQL(), { signal })).toEqual([{ id: 1 }])

		await Promise.all(
			[direct, nested, typed].map(async (predicate) => {
				expect(() => db.select().from(items).where(predicate).toSQL()).toThrow(
					/Missing with/u
				)
				expect(() => db.with(two).select().from(items).where(predicate).toSQL()).toThrow(
					/Missing with/u
				)
				expect(
					await db.with(one).select().from(items).where(predicate).execute({ signal })
				).toEqual([{ id: 1 }])
			})
		)

		let picked = db.$with('picked').as(db.select().from(items).where(nested))
		expect(() => db.with(two, picked).select().from(picked).toSQL()).toThrow(/Missing with/u)
		expect(await db.with(one, picked).select().from(picked).execute({ signal })).toEqual([
			{ id: 1 },
		])
	} finally {
		await Promise.all(
			tables.map((t) => db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 }))
		)
	}
})
