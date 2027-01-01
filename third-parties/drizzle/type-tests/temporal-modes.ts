import { type YdbDatabase } from '@ydbjs/drizzle'
import {
	date,
	date32,
	datetime,
	datetime64,
	timestamp,
	timestamp64,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let events = ydbTable('events', {
	day: date('start_date', { mode: 'date' }).notNull(),
	oldDay: date32({ mode: 'string' }),
	seconds: datetime({ mode: 'temporal' }),
	oldSeconds: datetime64('end_time', { mode: 'date' }),
	time: timestamp({ mode: 'string' }).notNull().defaultNow(),
	oldTime: timestamp64(),
})
expectTypeOf<typeof events.$inferSelect>().toEqualTypeOf<{
	day: Date
	oldDay: string | null
	seconds: Temporal.Instant | null
	oldSeconds: Date | null
	time: string
	oldTime: Temporal.Instant | null
}>()

declare let db: YdbDatabase
db.insert(events).values({ day: new Date(0), oldDay: '1969-12-31' })
eq(events.time, '2026-01-01T00:00:00Z')
// @ts-expect-error A temporal instant must be converted explicitly for a string column.
eq(events.time, Temporal.Now.instant())
// @ts-expect-error JavaScript Date columns require Date parameters.
db.update(events).set({ oldSeconds: '2001-02-03T04:05:06Z' })
// @ts-expect-error The timestamp codec does not infer a numeric epoch unit.
timestamp({ mode: 'number' })
