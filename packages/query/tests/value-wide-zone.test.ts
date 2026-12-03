import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query'
import { Primitive, TzDate32, TzDatetime64, TzTimestamp64 } from '@ydbjs/value/primitive'

type ZonedRow = {
	day: Primitive
	local_time: Temporal.ZonedDateTime
	precise_time: Temporal.ZonedDateTime
}

test('extended timezone columns preserve BCE dates, time zones and microseconds', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using client = new QueryClient(driver)
	let text = 'SELECT $date AS day, $datetime AS local_time, $timestamp AS precise_time'
	let parameters = {
		date: new TzDate32('-1-02-29,UTC'),
		datetime: new TzDatetime64('10000-01-01T12:34:56,Asia/Tokyo'),
		timestamp: new TzTimestamp64('-1-02-29T12:34:56.123456,UTC'),
	}

	await client.retrySession({ signal }, async (session) => {
		let raw = (await session.execute(text, parameters, { raw: true })).resultSets[0]!
		expect(raw.columns.map(({ name, type }) => [name, type?.type.value])).toEqual([
			['day', 68],
			['local_time', 69],
			['precise_time', 70],
		])
		expect(raw.rows).toMatchObject([
			{
				day: { value: { case: 'textValue', value: '-1-02-29,UTC' } },
				local_time: {
					value: { case: 'textValue', value: '10000-01-01T12:34:56,Asia/Tokyo' },
				},
				precise_time: {
					value: { case: 'textValue', value: '-1-02-29T12:34:56.123456,UTC' },
				},
			},
		])

		let [result] = (await session.execute<[ZonedRow]>(text, parameters)).resultSets
		let row = result.rows[0]!
		expect(row.day).toBeInstanceOf(Primitive)
		expect(row.day.type.id).toBe(68)
		expect(row.day.value).toBe('-1-02-29,UTC')
		expect(row.local_time).toBeInstanceOf(Temporal.ZonedDateTime)
		expect(row.local_time.toString()).toBe('+010000-01-01T12:34:56+09:00[Asia/Tokyo]')
		expect(row.precise_time).toBeInstanceOf(Temporal.ZonedDateTime)
		expect(row.precise_time.toString()).toBe('0000-02-29T12:34:56.123456+00:00[UTC]')
	})
})
