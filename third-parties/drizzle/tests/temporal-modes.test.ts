import { and, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import {
	createTable,
	date,
	date32,
	datetime,
	datetime64,
	int32,
	timestamp,
	timestamp64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB reads the same temporal cells as UTC strings, Dates and Temporal values', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let name = 'drizzle_time_' + crypto.randomUUID().replaceAll('-', '')
	let strings = ydbTable(name, {
		id: int32().primaryKey(),
		day: date('event_day', { mode: 'string' }),
		day32: date32({ mode: 'string' }),
		seconds: datetime({ mode: 'string' }),
		seconds64: datetime64({ mode: 'string' }),
		instant: timestamp({ mode: 'string' }),
		instant64: timestamp64({ mode: 'string' }),
	})
	let dates = ydbTable(name, {
		id: int32().primaryKey(),
		day: date('event_day', { mode: 'date' }),
		day32: date32({ mode: 'date' }),
		seconds: datetime({ mode: 'date' }),
		seconds64: datetime64({ mode: 'date' }),
		instant: timestamp({ mode: 'date' }),
		instant64: timestamp64({ mode: 'date' }),
	})
	let native = ydbTable(name, {
		id: int32().primaryKey(),
		day: date('event_day'),
		instant64: timestamp64({ mode: 'temporal' }),
	})

	await db.execute(createTable(strings), { signal })
	try {
		let row = {
			id: 1,
			day: '2024-02-29',
			day32: '0001-01-02',
			seconds: '2000-01-01T01:00:00+01:00',
			seconds64: '1969-12-31T23:59:59Z',
			instant: '2024-01-02T03:04:05.123456Z',
			instant64: '1970-01-01T00:59:59.999999+01:00',
		}
		let inserted = await db.insert(strings).values(row).returning().execute({ signal })
		expect(inserted).toEqual([
			{
				...row,
				seconds: '2000-01-01T00:00:00Z',
				instant64: '1969-12-31T23:59:59.999999Z',
			},
		])

		let [result] = await db.select().from(dates).execute({ signal })
		expect(result).toEqual({
			id: 1,
			day: new Date('2024-02-29T00:00:00Z'),
			day32: new Date('0001-01-02T00:00:00Z'),
			seconds: new Date('2000-01-01T00:00:00Z'),
			seconds64: new Date(-1000),
			instant: new Date('2024-01-02T03:04:05.123Z'),
			instant64: new Date(-1),
		})
		let [original] = await db.select().from(native).execute({ signal })
		expect(original!.day).toBeInstanceOf(Temporal.PlainDate)
		expect(original!.instant64!.epochNanoseconds).toBe(-1000n)

		await db
			.insert(dates)
			.values({ ...result!, id: 2 })
			.execute({ signal })
		let copy = await db
			.select()
			.from(strings)
			.where(eq(strings.instant64, '1969-12-31T23:59:59.999Z'))
			.execute({ signal })
		expect(copy).toEqual([
			{
				...row,
				id: 2,
				seconds: '2000-01-01T00:00:00Z',
				instant: '2024-01-02T03:04:05.123Z',
				instant64: '1969-12-31T23:59:59.999Z',
			},
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${strings}`, { timeout: 5000 })
	}
})

test('defaultNow timestamps in Date mode match the values used in subsequent filters', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let events = ydbTable('drizzle_now_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		ts: timestamp({ mode: 'date' }).notNull().defaultNow(),
		ts64: timestamp64({ mode: 'date' }).notNull().defaultNow(),
		day: date({ mode: 'string' }).notNull().default('2024-02-29'),
	})
	await db.execute(createTable(events), { signal })
	try {
		let [row] = await db.insert(events).values({ id: 1 }).returning().execute({ signal })
		expect(row).toMatchObject({
			ts: expect.any(Date),
			ts64: expect.any(Date),
			day: '2024-02-29',
		})
		let matches = await db
			.select()
			.from(events)
			.where(and(eq(events.ts, row!.ts), eq(events.ts64, row!.ts64)))
			.execute({ signal })
		expect(matches).toEqual([row])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${events}`, { timeout: 5000 })
	}
})
