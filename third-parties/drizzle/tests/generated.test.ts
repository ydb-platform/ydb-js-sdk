import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createTable,
	date,
	date32,
	datetime,
	datetime64,
	text,
	timestamp,
	timestamp64,
	tzTimestamp,
	uuid,
	ydbTable,
} from '../src/core.ts'
import { compile } from '../src/dialect.ts'
import { drizzle } from '../src/index.ts'

test('Drizzle binds a UUID per row and YDB evaluates UTC expressions during INSERT', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let events = ydbTable('events_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uuid().defaultRandom().primaryKey(),
		day: date().defaultNow().notNull(),
		day32: date32().defaultNow().notNull(),
		at: datetime().notNull().defaultNow(),
		at64: datetime64().notNull().defaultNow(),
		ts: timestamp().notNull().defaultNow(),
		ts64: timestamp64().notNull().defaultNow(),
	})
	let ddl = createTable(events)
	expect(compile(ddl).sql).not.toContain('DEFAULT')
	await db.execute(ddl, { signal })
	try {
		let insert = db.insert(events).values([{}, {}])
		let bound = insert.toSQL()
		expect(bound.params).toHaveLength(2)
		expect(bound.sql).toContain('CurrentUtcDate()')
		expect(bound.sql).toContain('CurrentUtcDatetime()')
		expect(bound.sql).toContain('CurrentUtcTimestamp()')
		expect(insert.returning().toSQL().params).toEqual(bound.params)
		let rows = await insert.returning().execute({ signal })
		expect(rows).toHaveLength(2)
		expect(rows[0]!.id).not.toBe(rows[1]!.id)
		for (let row of rows) {
			expect(row.id).toMatch(
				/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
			)
			expect(row.day.equals(row.day32)).toBe(true)
			expect(row.at.equals(row.at64)).toBe(true)
			expect(row.ts.equals(row.ts64)).toBe(true)
			expect(row.ts.epochMilliseconds).toBeGreaterThan(0)
		}
		let id = '00112233-4455-6677-8899-aabbccddeeff'
		let ts = Temporal.Instant.from('2000-01-02T03:04:05.123456Z')
		let [explicit] = await db.insert(events).values({ id, ts }).returning().execute({ signal })
		expect(explicit!.id).toBe(id)
		expect(explicit!.ts.equals(ts)).toBe(true)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${events}`, { timeout: 5000 })
	}
})

test('incompatible generated defaults fail during schema definition', () => {
	expect(() => text().defaultRandom()).toThrow(/UUID/u)
	expect(() => tzTimestamp().defaultNow()).toThrow(/UTC/u)
	expect(() => uuid().defaultRandom().defaultRandom()).toThrow(/already/u)
})
