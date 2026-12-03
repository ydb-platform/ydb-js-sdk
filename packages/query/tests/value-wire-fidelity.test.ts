import { install } from 'temporal-polyfill/shim'
import { Temporal } from 'temporal-polyfill'
import { Driver } from '@ydbjs/core'
import { fromJs, fromYdb } from '@ydbjs/value'
import { Optional } from '@ydbjs/value/optional'
import { Int32Type, type Primitive, Uuid } from '@ydbjs/value/primitive'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

install()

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
	let [[row]] = await sql<
		[{ id: string; absent: boolean; dates: Temporal.Instant[]; blobs: Uint8Array[] }]
	>`SELECT ${rebound} AS id, (${optional} IS NULL) AS absent, ${fromJs([dated])} AS dates, ${fromJs([Uint8Array.of(12, 13)])} AS blobs`.signal(
		signal
	)
	expect(row!.id).toBe('01234567-89ab-cdef-8123-456789abcdef')
	expect(row!.absent).toBe(false)
	expect(row!.dates.map((instant) => instant.epochNanoseconds)).toEqual([
		BigInt(dated.getTime()) * 1_000_000n,
	])
	expect(row!.blobs).toEqual([Buffer.from([12, 13])])
})

test('preserves zoned dates and projects zoned instants at the server CAST precision', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)
	let [[row]] = await sql<
		[
			{
				d: Primitive
				dt: Temporal.ZonedDateTime
				ts: Temporal.ZonedDateTime
				dUtc: Temporal.Instant
				dtUtc: Temporal.Instant
				tsUtc: Temporal.Instant
			},
		]
	>`
		$d = TzDate("2025-01-02,Asia/Tokyo");
		$dt = TzDatetime("2025-01-02T10:00:00,Asia/Tokyo");
		$ts = TzTimestamp("2025-01-02T10:00:00.001234,Asia/Tokyo");
		SELECT $d AS d, $dt AS dt, $ts AS ts, CAST($d AS Timestamp) AS dUtc,
			CAST($dt AS Timestamp) AS dtUtc, CAST($ts AS Timestamp) AS tsUtc
	`.signal(signal)
	expect(row!.d.value).toBe('2025-01-02,Asia/Tokyo')
	expect(row!.dUtc.epochNanoseconds).toBe(
		Temporal.ZonedDateTime.from('2025-01-02T00:00[Asia/Tokyo]').epochNanoseconds
	)
	expect(row!.dt.epochNanoseconds).toBe(row!.dtUtc.epochNanoseconds)
	expect(row!.ts.epochNanoseconds).toBe(row!.tsUtc.epochNanoseconds)
})
