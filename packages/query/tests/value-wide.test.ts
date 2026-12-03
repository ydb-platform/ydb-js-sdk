import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query'
import { Date32, Datetime64, Interval64, Timestamp64 } from '@ydbjs/value/primitive'

type WideRow = {
	day: Temporal.PlainDate
	seconds: Temporal.Instant
	micros: Temporal.Instant
	elapsed: Temporal.Duration
}

test('wide scalar columns retain signed wire units and exact Temporal values', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using client = new QueryClient(driver)
	let text = 'SELECT $day AS day, $seconds AS seconds, $micros AS micros, $interval AS elapsed'
	let parameters = {
		day: new Date32(-1),
		seconds: new Datetime64(-1n),
		micros: new Timestamp64(-1_000_001n),
		interval: new Interval64(-9_007_199_254_740_993n),
	}

	await client.retrySession({ signal }, async (session) => {
		let raw = (await session.execute(text, parameters, { raw: true })).resultSets[0]!
		expect(raw.rows).toMatchObject([
			{
				day: { value: { case: 'int32Value', value: -1 } },
				seconds: { value: { case: 'int64Value', value: -1n } },
				micros: { value: { case: 'int64Value', value: -1_000_001n } },
				elapsed: { value: { case: 'int64Value', value: -9_007_199_254_740_993n } },
			},
		])

		let [result] = (await session.execute<[WideRow]>(text, parameters)).resultSets
		let row = result.rows[0]!
		expect(row.day).toBeInstanceOf(Temporal.PlainDate)
		expect(row.day.toString()).toBe('1969-12-31')
		expect(row.seconds).toBeInstanceOf(Temporal.Instant)
		expect(row.seconds.epochNanoseconds).toBe(-1_000_000_000n)
		expect(row.micros).toBeInstanceOf(Temporal.Instant)
		expect(row.micros.epochNanoseconds).toBe(-1_000_001_000n)
		expect(row.elapsed).toBeInstanceOf(Temporal.Duration)
		expect(row.elapsed.toString()).toBe('-PT9007199254.740993S')
	})
})
