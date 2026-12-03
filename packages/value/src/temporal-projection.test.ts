import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import * as Ydb from '@ydbjs/api/value'
import { expect, test } from 'vitest'

import { fromJs, fromYdb, toJs } from './index.js'
import { Dict } from './dict.js'
import { List } from './list.js'
import { Optional } from './optional.js'
import { Struct } from './struct.js'
import { Tuple } from './tuple.js'
import {
	Datetime,
	Interval,
	Timestamp,
	TzDate,
	TzDate32,
	TzDatetime,
	TzDatetime64,
	TzTimestamp,
	TzTimestamp64,
	Date as YdbDate,
} from './primitive.js'

test('projects extended temporal types without changing their wire values', () => {
	let cases: [
		Ydb.Type_PrimitiveTypeId,
		Ydb.Value['value'],
		Temporal.PlainDate | Temporal.Instant | Temporal.Duration,
	][] = [
		[
			Ydb.Type_PrimitiveTypeId.DATE32,
			{ case: 'int32Value', value: -1 },
			Temporal.PlainDate.from('1969-12-31'),
		],
		[
			Ydb.Type_PrimitiveTypeId.DATETIME64,
			{ case: 'int64Value', value: -1n },
			Temporal.Instant.from('1969-12-31T23:59:59Z'),
		],
		[
			Ydb.Type_PrimitiveTypeId.TIMESTAMP64,
			{ case: 'int64Value', value: -1n },
			Temporal.Instant.from('1969-12-31T23:59:59.999999Z'),
		],
		[
			Ydb.Type_PrimitiveTypeId.INTERVAL64,
			{ case: 'int64Value', value: -9007199254740993n },
			Temporal.Duration.from('-PT9007199254.740993S'),
		],
	]
	for (let [id, scalar, temporal] of cases) {
		let type = create(Ydb.TypeSchema, { type: { case: 'typeId', value: id } })
		let wire = fromBinary(
			Ydb.ValueSchema,
			toBinary(Ydb.ValueSchema, create(Ydb.ValueSchema, { value: scalar }))
		)
		let decoded = fromYdb(wire, type)
		expect(decoded.type.encode()).toEqual(type)
		expect(decoded.encode()).toEqual(wire)
		let actual = toJs(decoded) as typeof temporal
		expect(actual.constructor).toBe(temporal.constructor)
		expect(actual.toString()).toBe(temporal.toString())
	}
})

test('projects standard temporal types in their exact YDB units', () => {
	for (let [value, expected] of [
		[new YdbDate(1), Temporal.PlainDate.from('1970-01-02')],
		[new Datetime(1), Temporal.Instant.from('1970-01-01T00:00:01Z')],
		[new Timestamp(1001n), Temporal.Instant.from('1970-01-01T00:00:00.001001Z')],
		[new Interval(-4294967297), Temporal.Duration.from('-PT4294.967297S')],
	] as const) {
		let decoded = fromYdb(value.encode(), value.type.encode())
		let actual = toJs(decoded) as typeof expected
		expect(actual.constructor).toBe(expected.constructor)
		expect(actual.toString()).toBe(expected.toString())
	}
})

test('projects temporal leaves inside structs, lists, optionals, tuples and dictionaries', () => {
	let row = new Struct({
		times: new List(new Optional(new Timestamp(1001n))),
		entries: new Dict([new Timestamp(1n), new Tuple(new YdbDate(1), new Interval(-1))]),
	})
	let result = toJs(fromYdb(row.encode(), row.type.encode())) as {
		times: Temporal.Instant[]
		entries: Map<Temporal.Instant, [Temporal.PlainDate, Temporal.Duration]>
	}
	expect(result.times[0]!.epochNanoseconds).toBe(1_001_000n)
	let [key, [day, duration]] = [...result.entries][0]!
	expect(key.epochNanoseconds).toBe(1000n)
	expect(day.toString()).toBe('1970-01-02')
	expect(duration.microseconds).toBe(-1)
})

test('projects timezone wall-clock fields and preserves zoned date-only values', () => {
	for (let zone of ['Asia/Tokyo', 'America/New_York']) {
		for (let month of [1, 7]) {
			for (let millisecond of [0, 1, 10, 99, 100, 999]) {
				let input = Temporal.ZonedDateTime.from({
					timeZone: zone,
					year: 2025,
					month,
					day: 15,
					hour: 12,
					minute: 34,
					second: 56,
					millisecond,
					microsecond: 123,
				})
				let value = new TzTimestamp(input)
				let decoded = fromYdb(value.encode(), value.type.encode())
				let actual = toJs(decoded) as Temporal.ZonedDateTime
				expect(actual.epochNanoseconds).toBe(input.epochNanoseconds)
				expect(actual.equals(input)).toBe(true)
			}
		}
		let input = Temporal.ZonedDateTime.from({ timeZone: zone, year: 2025, month: 1, day: 1 })
		for (let value of [
			new TzDatetime(input),
			new TzDatetime64(input),
			new TzTimestamp64(input),
			fromJs(input),
		]) {
			let decoded = fromYdb(value.encode(), value.type.encode())
			let actual = toJs(decoded) as Temporal.ZonedDateTime
			expect(actual.epochNanoseconds).toBe(input.epochNanoseconds)
			expect(actual.equals(input)).toBe(true)
		}
		for (let value of [new TzDate(input), new TzDate32(input)]) {
			let decoded = fromYdb(value.encode(), value.type.encode())
			expect(toJs(decoded)).toBe(decoded)
			expect(decoded.type.encode()).toEqual(value.type.encode())
			expect(decoded.encode()).toEqual(value.encode())
		}
	}
})
