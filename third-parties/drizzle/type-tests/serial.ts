import {
	bigserial,
	int32,
	primaryKey,
	serial,
	smallserial,
	text,
	ydbTable,
} from '@ydbjs/drizzle/core'
import type { YdbDatabase } from '@ydbjs/drizzle'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let docs = ydbTable('docs', {
	id: bigserial('doc_id').primaryKey(),
	line: smallserial(),
	counter: serial(),
	status: text().notNull().default('open'),
})
expectTypeOf<typeof docs.$inferSelect>().toEqualTypeOf<{
	id: bigint
	line: number
	counter: number
	status: string
}>()
expectTypeOf(await db.insert(docs).values({}).returning({ id: docs.id })).toEqualTypeOf<
	{ id: bigint }[]
>()
db.insert(docs).values([{ id: 21n }, { id: 99n }])
db.upsert(docs).values({ id: 42n })
// @ts-expect-error BigSerial keeps full Int64 precision.
db.insert(docs).values({ id: 42 })
// @ts-expect-error A generated primary key is required when targeting an existing row.
db.upsert(docs).values({ status: 'changed' })
// @ts-expect-error A sequence is already the default for this column.
serial().default(1)

let events = ydbTable('events', { tenant: int32().notNull(), id: serial() }, (t) => [
	primaryKey({ columns: [t.tenant, t.id] }),
])
db.insert(events).values({ tenant: 1 })
// @ts-expect-error Only the sequence component can be omitted.
db.insert(events).values({})
