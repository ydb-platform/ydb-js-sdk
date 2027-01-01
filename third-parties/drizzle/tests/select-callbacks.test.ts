import { count, desc, eq, gt, sql, sum } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { alias, createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('callbacks bind original expressions in predicates and sort by grouped aliases', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let orders = ydbTable('drizzle_cb_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		userId: int32('owner_id').notNull(),
		amount: int32().notNull(),
	})
	await db.execute(createTable(orders), { signal })
	try {
		await db
			.insert(orders)
			.values([
				{ id: 1, userId: 2, amount: 22 },
				{ id: 2, userId: 2, amount: 4 },
				{ id: 3, userId: 3, amount: 30 },
				{ id: 4, userId: 1, amount: 55 },
			])
			.execute({ signal })
		let totals = await db
			.select({
				owner: orders.userId.as('id'),
				total: sum(orders.amount).mapWith(Number).as('total_amount'),
				n: count(),
			})
			.from(orders)
			.where(({ owner }) => gt(owner, 1))
			.groupBy(({ owner }) => owner)
			.having(({ total }) => gt(total, 25))
			.orderBy(({ total, owner }) => [desc(total), owner])
			.execute({ signal })
		expect(totals).toEqual([
			{ owner: 3, total: 30, n: 1 },
			{ owner: 2, total: 26, n: 2 },
		])
		let ranked = await db
			.select({ owner: orders.userId, total: sum(orders.amount) })
			.from(orders)
			.groupBy(({ owner }) => owner)
			.orderBy(({ total }) => sql`COALESCE(${total}, 0)`)
			.execute({ signal })
		expect(ranked.map((row) => row.owner)).toEqual([2, 3, 1])

		let peerTable = alias(orders, 'peers')
		let orderTable = alias(orders, 'base')
		let matches = await db
			.select()
			.from(orderTable)
			.innerJoin(peerTable, ({ base, peers }) => eq(base.userId, peers.userId))
			.where(({ base }) => eq(base.id, 1))
			.orderBy(({ peers }) => desc(peers.id))
			.execute({ signal })
		expect(matches.map((row) => row.peers.id)).toEqual([2, 1])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${orders}`, { timeout: 5000 })
	}
})
