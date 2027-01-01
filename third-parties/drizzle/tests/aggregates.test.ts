import { desc, eq, gt, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	boolean,
	countIf,
	createTable,
	decimal,
	int32,
	sumIf,
	text,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('conditional totals preserve widened sums and skip false and NULL predicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let orders = ydbTable('orders_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		store: text().notNull(),
		paid: boolean(),
		units: int32(),
		amount: decimal({ precision: 22, scale: 2 }),
	})
	let fields = {
		n: countIf(orders.paid).as('n_paid'),
		units: sumIf(orders.units, orders.paid),
		total: sumIf(orders.amount, eq(orders.paid, true)),
	}

	await db.execute(createTable(orders), { signal })
	try {
		expect(await db.select(fields).from(orders).execute({ signal })).toEqual([
			{ n: 0, units: null, total: null },
		])
		await db
			.insert(orders)
			.values([
				{
					id: 1,
					store: 'a',
					paid: true,
					units: 2_000_000_000,
					amount: '9007199254740993.12',
				},
				{ id: 2, store: 'a', paid: true, units: 2_000_000_000, amount: '0.01' },
				{ id: 3, store: 'a', paid: false, units: 1, amount: '5.00' },
				{ id: 4, store: 'b', paid: null, units: 1, amount: '5.00' },
				{ id: 5, store: 'b', paid: true, units: null, amount: null },
				{ id: 6, store: 'c', paid: false, units: 1, amount: '1.00' },
			])
			.execute({ signal })
		let rows = await db
			.select({ store: orders.store, ...fields })
			.from(orders)
			.groupBy(orders.store)
			.having(({ n }) => gt(n, 0))
			.orderBy(({ n }) => desc(n))
			.execute({ signal })
		expect(rows).toEqual([
			{ store: 'a', n: 2, units: '4000000000', total: '9007199254740993.13' },
			{ store: 'b', n: 1, units: null, total: null },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${orders}`, { timeout: 5000 })
	}
})
