import type { YdbDatabase } from '@ydbjs/drizzle'
import { boolean, countIf, decimal, int32, int64, sumIf, text, ydbTable } from '@ydbjs/drizzle/core'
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
