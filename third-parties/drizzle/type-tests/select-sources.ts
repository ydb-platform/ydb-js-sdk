import type { YdbDatabase } from '@ydbjs/drizzle'
import { alias, index, indexView, int64, text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { and, count, desc, eq, gte, inArray, sum } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', {
	tenantId: uint64('tenant_id').notNull(),
	id: uint64().notNull(),
	managerId: uint64('manager_id'),
	name: text().notNull(),
})
let orders = ydbTable(
	'orders',
	{
		tenantId: uint64('tenant_id').notNull(),
		userId: uint64('user_id').notNull(),
		cents: int64().notNull(),
		status: text().notNull(),
	},
	(t) => [index('orders_by_status').on(t.tenantId, t.status, t.userId).cover(t.cents)]
)

let manager = alias(users, 'manager')
let reports = db.select().from(users).leftJoin(manager, eq(users.managerId, manager.id))
expectTypeOf<Awaited<typeof reports>>().toEqualTypeOf<
	{
		users: typeof users.$inferSelect
		manager: typeof users.$inferSelect | null
	}[]
>()

let paidOrders = indexView(orders, 'orders_by_status')
let scan = db.select().from(paidOrders)
expectTypeOf<Awaited<typeof scan>>().toEqualTypeOf<(typeof orders.$inferSelect)[]>()
let grouped = db
	.select({
		tenantId: orders.tenantId,
		userId: orders.userId,
		n: count().as('paid_count'),
		total: sum(orders.cents).as('total_cents'),
	})
	.from(paidOrders)
	.where(eq(orders.status, 'paid'))
	.groupBy(orders.tenantId, orders.userId)
	.having(gte(count(), 3))

let inline = grouped.as('paid')
let cte = db.$with('paid').as(grouped)
let preview = db.select().from(inline)
db.select()
	.from(users)
	.where(inArray(users.id, db.select({ id: inline.userId }).from(inline)))
let result = db.with(cte).select().from(cte)
expectTypeOf<Awaited<typeof preview>>().toEqualTypeOf<
	{
		tenantId: bigint
		userId: bigint
		n: number
		total: string | null
	}[]
>()
expectTypeOf<Awaited<typeof result>>().toEqualTypeOf<Awaited<typeof preview>>()

let report = db
	.with(cte)
	.select({
		buyer: users.name,
		manager: manager.name,
		count: cte.n,
		total: cte.total,
	})
	.from(users)
	.innerJoin(cte, and(eq(users.tenantId, cte.tenantId), eq(users.id, cte.userId)))
	.leftJoin(manager, and(eq(users.tenantId, manager.tenantId), eq(users.managerId, manager.id)))
	.orderBy(desc(cte.total))
expectTypeOf<Awaited<typeof report>>().toEqualTypeOf<
	{
		buyer: string
		manager: string | null
		count: number
		total: string | null
	}[]
>()

let outer = db.select({ count: inline.n }).from(users).leftJoin(inline, eq(users.id, inline.userId))
expectTypeOf<Awaited<typeof outer>>().toEqualTypeOf<{ count: number | null }[]>()

// @ts-expect-error The aggregate only exposes fields selected by the inner query.
db.select({ status: inline.status }).from(inline)
// @ts-expect-error Numeric YDB keys retain their source type through subqueries.
eq(inline.userId, 42)
// @ts-expect-error Only named expressions can be passed to with().
db.with(inline)

declare let physicalName: string
let people = ydbTable(physicalName, { id: uint64().primaryKey(), managerId: uint64() })
let boss = alias(people, 'boss')
let dynamic = db
	.select({ id: people.id, boss: boss.id })
	.from(people)
	.leftJoin(boss, eq(people.managerId, boss.id))
expectTypeOf<Awaited<typeof dynamic>>().toEqualTypeOf<{ id: bigint; boss: bigint | null }[]>()

let unique = db.$with('unique').as(db.selectDistinct({ owner: orders.userId }).from(orders))
let distinct = db
	.with(unique)
	.selectDistinct()
	.from(unique)
	.orderBy(({ owner }) => owner)
expectTypeOf<Awaited<typeof distinct>>().toEqualTypeOf<{ owner: bigint }[]>()
let distinctJoin = db
	.selectDistinct()
	.from(users)
	.leftJoin(manager, eq(users.managerId, manager.id))
expectTypeOf<Awaited<typeof distinctJoin>>().toEqualTypeOf<Awaited<typeof reports>>()
