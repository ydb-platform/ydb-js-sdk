import type { YdbDatabase } from '@ydbjs/drizzle'
import { type YdbDecimalConfig, decimal, uint32, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
declare let config: YdbDecimalConfig
expectTypeOf(decimal({ precision: 22, scale: 9 })).toEqualTypeOf(decimal(config))
let entries = ydbTable('entries', {
	id: uint32().primaryKey(),
	units: decimal('unit_count', { precision: 35, scale: 0, mode: 'bigint' }).notNull().default(0n),
	correction: decimal({ precision: 30, scale: 0, mode: 'bigint' }),
	price: decimal(config).notNull(),
	label: decimal('label', { precision: 20, scale: 0, mode: 'string' }),
})
expectTypeOf<typeof entries.$inferSelect>().toEqualTypeOf<{
	id: number
	units: bigint
	correction: bigint | null
	price: string
	label: string | null
}>()
expectTypeOf(
	await db.insert(entries).values({ id: 1, price: '0.1' }).returning({ total: entries.units })
).toEqualTypeOf<{ total: bigint }[]>()
db.update(entries).set({ correction: -1n }).where(eq(entries.units, 2n))
// @ts-expect-error bigint mode only represents whole numbers.
decimal({ precision: 20, scale: 2, mode: 'bigint' })
// @ts-expect-error A Number may round an exact decimal.
decimal('price', { precision: 35, scale: 0, mode: 'number' })
// @ts-expect-error A bigint column requires a bigint parameter.
eq(entries.units, '2')
// @ts-expect-error A string-mode column cannot accept an integer.
db.update(entries).set({ price: 2n })
// @ts-expect-error Defaults have the declared application type.
decimal({ precision: 10, scale: 0, mode: 'bigint' }).default(1)

declare let mode: 'string' | 'bigint'
let dynamic = ydbTable('dynamic', { units: decimal({ precision: 17, scale: 0, mode }).notNull() })
expectTypeOf<typeof dynamic.$inferSelect>().toEqualTypeOf<{ units: string | bigint }>()
