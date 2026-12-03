import { expect, inject, test } from 'vitest'
import type { Value as WireValue } from '@ydbjs/api/value'
import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { Interval, TzTimestamp, Uuid } from '@ydbjs/value/primitive'

type TemporalCollectionsRow = {
	dates: Temporal.PlainDate[]
	instants: Temporal.Instant[]
	maps: Map<string, number>[]
	bytes: Uint8Array[]
	doubles: number[]
}
type TemporalScalarsRow = {
	interval: Temporal.Duration
	timestamp: Temporal.ZonedDateTime
	uuid: string
}

function createDriver() {
	return new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
}

test('tagged collection parameters distinguish JavaScript Date from Temporal.PlainDate', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)
	let dates = [Temporal.PlainDate.from('2025-01-01')]
	let instants = [new Date('1970-01-01T00:00:02Z')]
	let maps = [new Map([['a', 1]])]
	let bytes = [Uint8Array.of(1, 2, 3)]
	let doubles = new Float64Array([16777217, Math.PI])

	let result = await sql<[TemporalCollectionsRow]>`
		SELECT ${dates} AS dates, ${instants} AS instants, ${maps} AS maps,
			${bytes} AS bytes, ${doubles} AS doubles
	`.signal(tc.signal)
	let row = result[0]![0]!

	expect(row.dates).toHaveLength(1)
	expect(row.dates[0]).toBeInstanceOf(Temporal.PlainDate)
	expect(row.dates[0]!.toString()).toBe('2025-01-01')
	expect(row.instants).toHaveLength(1)
	expect(row.instants[0]).toBeInstanceOf(Temporal.Instant)
	expect(row.instants[0]!.epochNanoseconds).toBe(2_000_000_000n)
	expect(row.maps).toEqual(maps)
	expect(row.doubles).toEqual([...doubles])
	expect(row.bytes).toHaveLength(1)
	expect(row.bytes[0]).toBeInstanceOf(Uint8Array)
	expect([...row.bytes[0]!]).toEqual([...bytes[0]!])
})

test('Temporal interval and timezone timestamp results retain microsecond precision', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)
	let interval = new Interval(-4_294_967_297)
	let expectedTimestamp = Temporal.ZonedDateTime.from('2025-01-01T00:00:00.001234+00:00[UTC]')
	let timestamp = new TzTimestamp(expectedTimestamp)
	let uuid = new Uuid('00112233-4455-6677-8899-aabbccddeeff')

	let result = await sql<
		[TemporalScalarsRow]
	>`SELECT ${interval} AS interval, ${timestamp} AS timestamp, ${uuid} AS uuid`.signal(tc.signal)

	expect(
		Temporal.Duration.compare(
			result[0]![0]!.interval,
			Temporal.Duration.from('-PT4294.967297S')
		)
	).toBe(0)
	expect(result[0]![0]!.timestamp.epochNanoseconds).toBe(expectedTimestamp.epochNanoseconds)
	expect(result[0]![0]!.timestamp.toString()).toMatch(/\[UTC\]$/)
	expect(result[0]![0]!.uuid).toBe('00112233-4455-6677-8899-aabbccddeeff')
})

test('buffered and streamed timestamps agree with the exact microseconds returned by YDB', async ({
	signal,
}) => {
	using driver = createDriver()
	await using client = new QueryClient(driver)
	let text = 'SELECT Timestamp("1970-01-01T00:00:01.234567Z") AS timestamp;'
	type Row = { timestamp: Temporal.Instant }
	await client.retrySession({ signal }, async (session) => {
		let buffered = await session.execute<[Row]>(text)
		expect(buffered.resultSets[0].rows[0]!.timestamp.epochNanoseconds).toBe(1_234_567_000n)
		let nanoseconds: bigint[] = []
		for await (let part of session.stream<Row>(text)) {
			for (let row of part.rows) nanoseconds.push(row.timestamp.epochNanoseconds)
		}
		expect(nanoseconds).toEqual([1_234_567_000n])
		let raw = await session.execute<[{ timestamp: WireValue }]>(text, {}, { raw: true })
		expect(raw.resultSets[0].rows[0]!.timestamp.value).toEqual({
			case: 'uint64Value',
			value: 1_234_567n,
		})
	})
})
