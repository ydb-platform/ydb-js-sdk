import type { YdbDatabase } from '@ydbjs/drizzle'
import { date32, int32, text, timestamp, tzTimestamp, uuid, ydbTable } from '@ydbjs/drizzle/core'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let events = ydbTable('events', {
	id: uuid().primaryKey().defaultRandom(),
	day: date32().defaultNow(),
	ts: timestamp().notNull().defaultNow(),
})
expectTypeOf<typeof events.$inferInsert>().toEqualTypeOf<{
	id?: string | undefined
	day?: Temporal.PlainDate | null | undefined
	ts?: Temporal.Instant | undefined
}>()
expectTypeOf(await db.insert(events).values({}).returning()).toEqualTypeOf<
	{ id: string; day: Temporal.PlainDate | null; ts: Temporal.Instant }[]
>()
// @ts-expect-error UPSERT must not overwrite previously generated timestamps.
db.upsert(events).values({ id: crypto.randomUUID() })
// @ts-expect-error Only UUID columns support defaultRandom.
text().defaultRandom()
// @ts-expect-error Numeric columns cannot accept a UTC timestamp.
int32().defaultNow()
// @ts-expect-error UTC defaults do not infer a wall-clock time zone.
tzTimestamp().defaultNow()
