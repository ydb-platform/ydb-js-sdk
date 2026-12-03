import { Driver } from '@ydbjs/core'
import { fromJs, fromYdb } from '@ydbjs/value'
import { Optional } from '@ydbjs/value/optional'
import { Int32Type, Uuid } from '@ydbjs/value/primitive'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

test('YDB sees the original UUID, optional depth and list element types when binding', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)
	let uuid = new Uuid('01234567-89ab-cdef-8123-456789abcdef')
	let rebound = fromYdb(uuid.encode(), uuid.type.encode())
	let optional = new Optional(new Optional(null, new Int32Type()))
	let dated = new Date('2025-01-02T03:04:05Z')
	let result =
		await sql`SELECT ${rebound} AS id, (${optional} IS NULL) AS absent, ${fromJs([dated])} AS dates, ${fromJs([Uint8Array.of(12, 13)])} AS blobs`.signal(
			signal
		)
	expect(result).toEqual([
		[
			{
				id: '01234567-89ab-cdef-8123-456789abcdef',
				absent: false,
				dates: [dated],
				blobs: [Buffer.from([12, 13])],
			},
		],
	])
})

test('zoned YDB values project to the same instant as a server CAST', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)
	let [[row]] = await sql<
		[{ d: Date; dt: Date; ts: Date; dUtc: Date; dtUtc: Date; tsUtc: Date }]
	>`
		$d = TzDate("2025-01-02,Asia/Tokyo");
		$dt = TzDatetime("2025-01-02T10:00:00,Asia/Tokyo");
		$ts = TzTimestamp("2025-01-02T10:00:00.001000,Asia/Tokyo");
		SELECT $d AS d, $dt AS dt, $ts AS ts, CAST($d AS Timestamp) AS dUtc,
			CAST($dt AS Timestamp) AS dtUtc, CAST($ts AS Timestamp) AS tsUtc
	`.signal(signal)
	expect(row!.d.getTime()).toBe(row!.dUtc.getTime())
	expect(row!.dt.getTime()).toBe(row!.dtUtc.getTime())
	expect(row!.ts.getTime()).toBe(row!.tsUtc.getTime())
})
