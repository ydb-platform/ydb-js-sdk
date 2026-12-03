import { fromYdb } from '@ydbjs/value'
import { Datetime, Interval, Timestamp, Date as YdbDate } from '@ydbjs/value/primitive'
import { expect, test } from 'vitest'

import { drizzle } from '../../index.ts'
import { date, datetime, interval, timestamp, ydbTable } from '../../schema.ts'
import { currentUtcDate, currentUtcDatetime, currentUtcTimestamp } from '../../sql.ts'

let table = ydbTable('ledger', {
	day: date('day'),
	at: datetime('at'),
	created: timestamp('created'),
	elapsed: interval('elapsed'),
})

test.for(['typed', 'decoded', 'native'] as const)(
	'maps date and interval result fields from a %s remote executor',
	async (mode) => {
		let instant = new Date('2025-01-02T03:04:05.001Z')
		let day = new Date('2025-01-02T00:00:00.000Z')
		let seconds = new Date('2025-01-02T03:04:05.000Z')
		let elapsed = -4_294_967_296
		let typed = [
			new YdbDate(instant),
			new Datetime(instant),
			new Timestamp(instant),
			new Interval(elapsed),
		]
		let native = [day, seconds, instant, elapsed]
		let values =
			mode === 'native'
				? native
				: mode === 'decoded'
					? typed.map((v) => fromYdb(v.encode(), v.type.encode()))
					: typed
		let db = drizzle(async () => ({ rows: [values] }))
		let [row] = await db
			.select({
				day: table.day,
				at: table.at,
				created: table.created,
				elapsed: table.elapsed,
			})
			.from(table)
		expect(row).toEqual({ day, at: seconds, created: instant, elapsed })
	}
)

test('preserves native Date identity and nullable remote fields', async () => {
	let day = new Date('2025-01-02T00:00:00Z')
	let stamp = new Date('2025-01-02T03:04:05.001Z')
	let db = drizzle(async () => ({ rows: [{ day, created: stamp, elapsed: null }] }))
	let [row] = (await db
		.select({ day: table.day, created: table.created, elapsed: table.elapsed })
		.from(table)) as { day: Date; created: Date; elapsed: number | null }[]
	expect(row!.day).toBe(day)
	expect(row!.created).toBe(stamp)
	expect(row!.elapsed).toBeNull()
})

test('UTC functions project typed remote values as native Dates', async () => {
	let instant = new Date('2025-01-02T03:04:05.001Z')
	let typed = [new YdbDate(instant), new Datetime(instant), new Timestamp(instant)]
	let db = drizzle(async () => ({ rows: [typed] }))
	let [row] = await db
		.select({ day: currentUtcDate(), at: currentUtcDatetime(), created: currentUtcTimestamp() })
		.execute()
	expect(row).toEqual({
		day: new Date('2025-01-02T00:00:00Z'),
		at: new Date('2025-01-02T03:04:05Z'),
		created: instant,
	})
})
