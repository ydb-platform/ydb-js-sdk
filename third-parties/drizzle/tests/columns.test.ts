import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	bytes,
	date,
	date32,
	datetime,
	datetime64,
	decimal,
	dyNumber,
	float,
	int16,
	int8,
	interval,
	interval64,
	json,
	jsonDocument,
	timestamp64,
	tzDate,
	tzDate32,
	tzDatetime,
	tzDatetime64,
	tzTimestamp,
	tzTimestamp64,
	uint16,
	uint8,
	uuid,
	ydbTable,
	yson,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('typed writes and reads preserve exact decimals, UUIDs, JSON and binary data', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let data = ydbTable('drizzle_types_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uuid().primaryKey(),
		amount: decimal({ precision: 22, scale: 9 }),
		n: dyNumber(),
		payload: bytes(),
		info: json(),
		doc: jsonDocument(),
		serialized: yson(),
		i8: int8(),
		i16: int16(),
		u8: uint8(),
		u16: uint16(),
		ratio: float(),
	})
	await db.execute(
		sql`CREATE TABLE ${data} (
		id Uuid NOT NULL, amount Decimal(22,9), n DyNumber, payload String, info Json, doc JsonDocument, serialized Yson,
		i8 Int8, i16 Int16, u8 Uint8, u16 Uint16, ratio Float, PRIMARY KEY (id)
	)`,
		{ signal }
	)
	try {
		let row = {
			id: '00112233-4455-6677-8899-aabbccddeeff',
			amount: '9876543210123.123456789',
			n: '123.45',
			payload: new Uint8Array([0, 0xff, 1]),
			info: 'false',
			doc: { list: [false, null, 42] },
			serialized: new TextEncoder().encode('[1;2;]'),
			i8: -128,
			i16: -32768,
			u8: 255,
			u16: 65535,
			ratio: 1.5,
		}
		await db.insert(data).values(row).execute({ signal })
		let [result] = await db.select().from(data).where(eq(data.id, row.id)).execute({ signal })
		expect(result!.payload).toBeInstanceOf(Uint8Array)
		expect(result!.serialized).toBeInstanceOf(Uint8Array)
		expect({
			...result,
			payload: Uint8Array.from(result!.payload!),
			serialized: Uint8Array.from(result!.serialized!),
		}).toEqual({ ...row, n: '.12345e3' })
		await db
			.update(data)
			.set({ info: [1, 'a'], doc: null })
			.where(eq(data.id, row.id))
			.execute({ signal })
		expect(
			await db.select({ info: data.info, doc: data.doc }).from(data).execute({ signal })
		).toEqual([{ info: [1, 'a'], doc: null }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${data}`, { timeout: 5000 })
	}
})

test('temporal parameters retain dates, time zones and microseconds', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let time = ydbTable('time', {
		d: date(),
		d32: date32(),
		dt: datetime(),
		dt64: datetime64(),
		ts64: timestamp64(),
		span: interval(),
		span64: interval64(),
		tz: tzDate(),
		tz32: tzDate32(),
		local: tzDatetime(),
		local64: tzDatetime64(),
		precise: tzTimestamp(),
		precise64: tzTimestamp64(),
	})
	let day = Temporal.PlainDate.from('2025-01-03')
	let instant = Temporal.Instant.from('2025-01-03T11:00:00Z')
	let exact = Temporal.Instant.from('1965-07-01T10:00:00.123456Z')
	let local = Temporal.ZonedDateTime.from('2025-01-03T11:00:00[Asia/Tokyo]')
	let precise = local.add({ microseconds: 1 })
	let span = Temporal.Duration.from({ seconds: 3, microseconds: 5 })
	let values = {
		d: day,
		d32: day,
		dt: instant,
		dt64: instant,
		ts64: exact,
		span,
		span64: span,
		tz: '2025-01-03,UTC',
		tz32: '2025-01-03,UTC',
		local,
		local64: local,
		precise,
		precise64: precise,
	}
	let expressions = Object.entries(values).map(
		([key, v]) =>
			sql`${sql.param(v, time[key as keyof typeof values])} AS ${sql.identifier(key)}`
	)
	let [result] = await db.execute(sql`SELECT ${sql.join(expressions, sql`, `)}`, { signal })
	for (let [name, expected] of Object.entries(values)) {
		let actual = time[name as keyof typeof values].mapFromDriverValue(result![name])
		expect(String(actual), name).toBe(String(expected))
	}
})
