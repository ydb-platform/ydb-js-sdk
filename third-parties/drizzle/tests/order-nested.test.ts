import { asc, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('a nested page orders by the projected source column or rejects its shadow', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('ordered_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		price: int32(),
	})
	let ambiguous = db.select({ price: items.id }).from(items).orderBy(asc(items.price)).limit(1)
	expect(() => ambiguous.as('page')).toThrow(/shadowed/u)
	expect(() => db.$with('page').as(ambiguous)).toThrow(/shadowed/u)
	await db.execute(createTable(items), { signal })
	try {
		await db
			.insert(items)
			.values([
				{ id: 1, price: 20 },
				{ id: 2, price: 10 },
			])
			.execute({ signal })
		let page = db
			.select({ price: items.id, cents: items.price })
			.from(items)
			.orderBy(asc(items.price))
			.limit(1)
			.as('page')
		expect(await db.select().from(page).execute({ signal })).toEqual([{ price: 2, cents: 10 }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
