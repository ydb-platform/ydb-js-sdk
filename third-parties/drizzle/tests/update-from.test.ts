import { and, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, primaryKey, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('UPDATE FROM uses the full target key and rejects ambiguous matches atomically', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let products = ydbTable(
		'products_' + suffix,
		{
			tenant: int32().notNull(),
			id: int32('sku').notNull(),
			price: int32().notNull(),
			note: text(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let offers = ydbTable('offers_' + suffix, {
		id: int32().primaryKey(),
		team: int32().notNull(),
		sku: int32().notNull(),
		amount: int32().notNull(),
		memo: text(),
	})
	try {
		await Promise.all([products, offers].map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(products)
			.values([
				{ tenant: 1, id: 1, price: 8, note: 'old' },
				{ tenant: 2, id: 1, price: 9, note: 'unchanged' },
			])
			.execute({ signal })
		await db
			.insert(offers)
			.values({ id: 1, team: 1, sku: 1, amount: 7, memo: null })
			.execute({ signal })
		let from = db.update(products).set({ price: offers.amount, note: offers.memo }).from(offers)
		let condition = and(eq(products.tenant, offers.team), eq(products.id, offers.sku))
		let updated = await from.where(condition).returning().execute({ signal })
		expect(updated).toEqual([{ tenant: 1, id: 1, price: 7, note: null }])
		await db
			.insert(offers)
			.values([
				{ id: 2, team: 1, sku: 1, amount: 100 },
				{ id: 3, team: 2, sku: 1, amount: 101 },
			])
			.execute({ signal })
		await expect(from.where(condition).execute({ signal })).rejects.toThrow(
			/Multiple source rows/u
		)
		expect(
			await db.select().from(products).orderBy(products.tenant).execute({ signal })
		).toEqual([...updated, { tenant: 2, id: 1, price: 9, note: 'unchanged' }])
		let chosen = db.$with('chosen').as(db.select().from(offers).where(eq(offers.team, 2)))
		let applied = await db
			.with(chosen)
			.update(products)
			.set({ price: chosen.amount })
			.from(chosen)
			.where(and(eq(products.id, chosen.sku), eq(products.tenant, chosen.team)))
			.returning({ price: products.price })
			.execute({ signal })
		expect(applied).toEqual([{ price: 101 }])
	} finally {
		await Promise.all(
			[products, offers].map((t) =>
				db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 })
			)
		)
	}
})
