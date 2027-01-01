import { and, count, desc, eq, gte, inArray, max, sql, sum } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	type YdbTable,
	alias,
	createTable,
	decimal,
	index,
	indexView,
	int64,
	primaryKey,
	text,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('group paid orders by tenant and customer, then join managers without mixing tenants', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let prefix = 'report_' + crypto.randomUUID().replaceAll('-', '') + '_'
	let tenants = ydbTable(prefix + 'tenants', {
		id: uint64().primaryKey(),
		name: text().notNull(),
	})
	let users = ydbTable(
		prefix + 'users',
		{
			tenantId: uint64('tenant_id').notNull(),
			id: uint64().notNull(),
			name: text().notNull(),
			managerId: uint64('manager_id'),
		},
		(t) => [primaryKey({ columns: [t.tenantId, t.id] })]
	)
	let orders = ydbTable(
		prefix + 'orders',
		{
			tenantId: uint64('tenant_id').notNull(),
			id: uint64().notNull(),
			userId: uint64('user_id').notNull(),
			status: text().notNull(),
			cents: int64().notNull(),
		},
		(t) => [
			primaryKey({ columns: [t.tenantId, t.id] }),
			index('orders_by_status').on(t.tenantId, t.status, t.userId).cover(t.cents),
		]
	)

	let tables: YdbTable[] = [tenants, users, orders]
	try {
		await Promise.all(tables.map((table) => db.execute(createTable(table), { signal })))
		await db.execute(
			sql`UPSERT INTO ${tenants} (id, name) VALUES (42ul,'North'u), (77ul,'South'u)`,
			{ signal }
		)
		await db.execute(
			sql`UPSERT INTO ${users} (tenant_id, id, name, manager_id) VALUES
		(42ul, 1ul, 'Ada'u,  3ul),
		(42ul, 2ul, 'Bob'u,  3ul),
		(42ul, 3ul, 'Eve'u,  NULL),
		(77ul, 1ul, 'Alan'u, 3ul),
		(77ul, 3ul, 'Meg'u,  NULL)`,
			{ signal }
		)
		await db.execute(
			sql`UPSERT INTO ${orders} (tenant_id, id, user_id, status, cents) VALUES
		(42ul, 1ul, 1ul, 'paid'u, 1200l),
		(42ul, 2ul, 1ul, 'paid'u, 2300l),
		(42ul, 3ul, 1ul, 'paid'u, 1500l),
		(42ul, 4ul, 2ul, 'paid'u, 9900l),
		(42ul, 5ul, 2ul, 'paid'u, 1000l),
		(42ul, 6ul, 2ul, 'cancelled'u, 7500l),
		(42ul, 7ul, 3ul, 'paid'u, 550l),
		(42ul, 8ul, 3ul, 'paid'u, 700l),
		(42ul, 9ul, 3ul, 'paid'u, 750l),
		(77ul, 1ul, 1ul, 'paid'u, 99999l)`,
			{ signal }
		)

		let grouped = db
			.select({
				tenantId: orders.tenantId,
				userId: orders.userId,
				n: count().as('paid_count'),
				total: sum(orders.cents).as('total_cents'),
			})
			.from(indexView(orders, 'orders_by_status'))
			.where(and(eq(orders.tenantId, 42n), eq(orders.status, 'paid')))
			.groupBy(orders.tenantId, orders.userId)
			.having(gte(count(), 3))

		expect(grouped.toSQL().sql).toContain(' VIEW `orders_by_status`')
		let summary = grouped.as('summary')
		let preview = await db
			.select()
			.from(summary)
			.where(eq(summary.userId, 1n))
			.execute({ signal })
		expect(preview).toEqual([{ tenantId: 42n, userId: 1n, n: 3, total: '5000' }])

		let ids = db.select({ id: summary.userId }).from(summary)
		let qualified = await db
			.select({ name: users.name })
			.from(users)
			.where(and(eq(users.tenantId, 42n), inArray(users.id, ids)))
			.orderBy(users.name)
			.execute({ signal })
		expect(qualified).toEqual([{ name: 'Ada' }, { name: 'Eve' }])

		let paid = db.$with('paid').as(grouped)
		let manager = alias(users, 'manager')
		let report = await db
			.with(paid)
			.select({
				tenant: tenants.name,
				buyer: users.name,
				manager: manager.name,
				n: paid.n,
				total: paid.total,
			})
			.from(paid)
			.innerJoin(tenants, eq(tenants.id, paid.tenantId))
			.innerJoin(users, and(eq(users.tenantId, paid.tenantId), eq(users.id, paid.userId)))
			.leftJoin(
				manager,
				and(eq(users.tenantId, manager.tenantId), eq(users.managerId, manager.id))
			)
			.orderBy(desc(paid.total), users.name)
			.limit(10)
			.execute({ signal })
		expect(report).toEqual([
			{ tenant: 'North', buyer: 'Ada', manager: 'Eve', n: 3, total: '5000' },
			{ tenant: 'North', buyer: 'Eve', manager: null, n: 3, total: '2000' },
		])
	} finally {
		await Promise.all(
			tables.map((table) => db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 }))
		)
	}
})

test('a filter on an aggregate binds the value using the original column codec', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let ledger = ydbTable('ledger_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		price: decimal({ precision: 22, scale: 9 }).notNull(),
	})
	await db.execute(createTable(ledger), { signal })
	try {
		let totals = db
			.select({ last: max(ledger.price).as('max_price') })
			.from(ledger)
			.as('totals')
		let price = '9876543210123.123456789'
		await db.insert(ledger).values({ id: 1n, price }).execute({ signal })
		let found = await db.select().from(totals).where(eq(totals.last, price)).execute({ signal })
		expect(found).toEqual([{ last: price }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${ledger}`, { timeout: 5000 })
	}
})
