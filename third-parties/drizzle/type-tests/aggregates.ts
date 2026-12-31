import type { YdbDatabase } from '@ydbjs/drizzle'
import {
	aggregateList,
	aggregateListDistinct,
	boolean,
	countIf,
	decimal,
	int32,
	int64,
	sumIf,
	text,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { eq, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let orders = ydbTable('orders', {
	id: int32().primaryKey(),
	name: text(),
	paid: boolean(),
	price: decimal({ precision: 22, scale: 2 }),
	cents: int64({ mode: 'string' }),
})

let totals = db
	.select({
		n: countIf(orders.paid),
		total: sumIf(orders.price, eq(orders.paid, true)),
		cents: sumIf(orders.cents, orders.paid),
		expression: sumIf(sql`${orders.id} * 2`, orders.paid),
	})
	.from(orders)

expectTypeOf<Awaited<typeof totals>>().toEqualTypeOf<
	{ n: number; total: string | null; cents: string | null; expression: string | null }[]
>()
// @ts-expect-error Text cannot be used as a predicate.
countIf(orders.name)
// @ts-expect-error Text is not an amount.
sumIf(orders.name, orders.paid)

let lists = db
	.select({
		ids: aggregateList(orders.cents),
		names: aggregateListDistinct(orders.name, 3),
		rows: aggregateList({ id: orders.id, name: orders.name, size: sql<number>`1` }).filter(
			orders.paid
		),
	})
	.from(orders)

expectTypeOf<Awaited<typeof lists>>().toEqualTypeOf<
	{ ids: string[]; names: string[]; rows: { id: number; name: string | null; size: number }[] }[]
>()
// @ts-expect-error Struct members must be columns or SQL expressions.
aggregateList({ name: 'full_name' })
// @ts-expect-error A raw string is not a predicate.
aggregateList(orders.id).filter('paid')
