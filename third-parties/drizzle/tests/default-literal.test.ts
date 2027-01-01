import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import {
	boolean,
	bytes,
	createTable,
	date32,
	decimal,
	double,
	float,
	int64,
	int8,
	interval64,
	json,
	jsonDocument,
	text,
	timestamp,
	uint32,
	uint64,
	uuid,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('a raw YQL insert receives the declared defaults without client-side substitution', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let label = 'Привет, "Ann\'s" \\path\n\t\0ff"); -- --> statement-breakpoint 🍐'
	let payload = new Uint8Array([0x00, 0x22, 0x5c, 0xff])
	let key = '00112233-4455-6677-8899-aabbccddeeff'
	let instant = Temporal.Instant.from('2025-01-02T03:04:05.123456Z')
	let day = Temporal.PlainDate.from('0000-01-01')
	let duration = Temporal.Duration.from('-PT1.012345S')
	let table = ydbTable('literal_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint32().primaryKey(),
		label: text().notNull().default(label),
		payload: bytes().default(payload),
		key: uuid().default(key),
		active: boolean().default(false),
		delta: int8().default(-128),
		min: int64().default(-(2n ** 63n)),
		max: uint64().default(2n ** 64n - 1n),
		price: decimal({ precision: 22, scale: 9 }).default('9876543210123.123456789'),
		ratio: float().default(1.25),
		tiny: double().default(-1e-250),
		info: json().default({ label }),
		doc: jsonDocument().default([false, 0]),
		instant: timestamp().default(instant),
		day: date32().default(day),
		duration: interval64().default(duration),
	})
	await db.execute(createTable(table), { signal })
	try {
		await db.execute(sql`INSERT INTO ${table} (id) VALUES (1u)`, { signal })
		let [row] = await db.select().from(table).execute({ signal })
		expect(row).toMatchObject({
			id: 1,
			label,
			key,
			active: false,
			delta: -128,
			min: -(2n ** 63n),
			max: 2n ** 64n - 1n,
			price: '9876543210123.123456789',
			ratio: 1.25,
			tiny: -1e-250,
			info: { label },
			doc: [false, 0],
		})
		expect(Uint8Array.from(row!.payload!)).toEqual(payload)
		expect(String(row!.instant)).toBe(String(instant))
		expect(String(row!.day)).toBe(String(day))
		expect(String(row!.duration)).toBe(String(duration))
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 })
	}
})
