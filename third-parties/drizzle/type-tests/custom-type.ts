import type { YdbDatabase } from '@ydbjs/drizzle'
import { customType, int32, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

type Money = { cents: bigint }
export let money = customType<{ data: Money; driverData: bigint }>({
	dataType: () => 'Int64',
	toDriver: (amount) => amount.cents,
	fromDriver: (cents) => ({ cents }),
})

export let bills = ydbTable('bills', {
	id: int32().primaryKey(),
	total: money('total_cents').notNull(),
	refund: money(),
})
expectTypeOf<typeof bills.$inferSelect>().toEqualTypeOf<{
	id: number
	total: Money
	refund: Money | null
}>()
let exact = customType<{ data: string; config: { scale: number }; configRequired: true }>({
	dataType: ({ scale }) => `Decimal(20,${scale})`,
})
exact('value', { scale: 2 }).default('0.00')
// @ts-expect-error This column requires a configuration.
exact()
declare let db: YdbDatabase
db.insert(bills).values({ id: 1, total: { cents: 100n } })
eq(bills.total, { cents: 100n })
// @ts-expect-error Predicates use the application type, not the physical type.
eq(bills.total, 100n)
// @ts-expect-error Defaults must be converted by the same codec as regular values.
money().$defaultFn(() => 100n)
// @ts-expect-error Both directions must be defined for unrelated types.
customType<{ data: Money; driverData: bigint }>({ dataType: () => 'Int64' })

// @ts-expect-error Int64 stores bigint, not text.
customType<{ data: string }>({ dataType: () => 'Int64' })
