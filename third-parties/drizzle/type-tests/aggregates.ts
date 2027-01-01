import type { YdbDatabase } from '@ydbjs/drizzle'
import {
	aggregateList,
	aggregateListDistinct,
	boolean,
	countIf,
	decimal,
	int32,
	int64,
	maxBy,
	minBy,
	percentile,
	sumIf,
	text,
	top,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { type SQL, eq, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let orders = ydbTable('orders', {
	id: int32().primaryKey(),
	name: text(),
	paid: boolean(),
	price: decimal({ precision: 22, scale: 2 }),
	whole: decimal({ precision: 20, scale: 0, mode: 'bigint' }),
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

let ordered = db
	.select({
		first: minBy(orders.cents, orders.id),
		last: maxBy(orders.id, orders.name),
		price: maxBy(orders.price, orders.id),
		most: top(orders.cents, 3),
		p95: percentile(orders.cents, 0.95),
	})
	.from(orders)

expectTypeOf<Awaited<typeof ordered>>().toEqualTypeOf<
	{
		first: string | null
		last: number | null
		price: string | null
		most: string[]
		p95: number | null
	}[]
>()

let source = db.select({ id: orders.id, paid: orders.paid }).from(orders).as('source')
expectTypeOf(countIf(source.paid)).toEqualTypeOf<SQL<number>>()
expectTypeOf(sumIf(source.id, source.paid)).toEqualTypeOf<SQL<string | null>>()
expectTypeOf(percentile(source.id, 0.5)).toEqualTypeOf<SQL<number | null>>()
// @ts-expect-error Percentiles require explicit conversion of Decimal to an approximate type.
percentile(orders.price, 0.9)
// @ts-expect-error Decimal storage still requires conversion in bigint mode.
percentile(orders.whole, 0.9)
// @ts-expect-error A text field is not a numeric input.
percentile(orders.name, 0.5)
// @ts-expect-error TOP requires a bound.
top(orders.id)
