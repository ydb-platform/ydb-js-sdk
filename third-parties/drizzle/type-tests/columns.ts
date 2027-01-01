import {
	bytes,
	date,
	datetime64,
	decimal,
	dyNumber,
	float,
	int16,
	int8,
	interval64,
	json,
	jsonDocument,
	uint16,
	uint8,
	uuid,
	ydbTable,
	yson,
} from '@ydbjs/drizzle/core'
import type { YdbDatabase } from '@ydbjs/drizzle'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let data = ydbTable('data', {
	id: uuid().primaryKey(),
	price: decimal('unit_price', { precision: 22, scale: 9 }).notNull(),
	balance: dyNumber(),
	payload: bytes(),
	info: json<{ title: string }>().notNull(),
	tags: jsonDocument<string[]>(),
	date: date(),
	time: datetime64(),
	duration: interval64(),
	counters: yson(),
	a: uint8(),
	b: uint16(),
	c: int8(),
	d: int16(),
	ratio: float(),
})
expectTypeOf<typeof data.$inferSelect>().toEqualTypeOf<{
	id: string
	price: string
	balance: string | null
	payload: Uint8Array | null
	info: { title: string }
	tags: string[] | null
	date: Temporal.PlainDate | null
	time: Temporal.Instant | null
	duration: Temporal.Duration | null
	counters: Uint8Array | null
	a: number | null
	b: number | null
	c: number | null
	d: number | null
	ratio: number | null
}>()
db.insert(data).values({
	id: '00112233-4455-6677-8899-aabbccddeeff',
	price: '12.39',
	info: { title: 'name' },
})
// @ts-expect-error Decimal parameters require exact decimal text.
eq(data.price, 12.39)
// @ts-expect-error JSON values must match the declared shape.
db.update(data).set({ info: { title: 123 } })
// @ts-expect-error Binary strings must be supplied as bytes.
db.update(data).set({ payload: 'data' })
