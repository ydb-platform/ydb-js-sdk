import { Temporal as AppTemporal } from 'temporal-polyfill/implementation'
import { afterEach, expect, expectTypeOf, test, vi } from 'vitest'
import { fromJs, fromYdb, toJs } from './index.js'
import { List, ListType } from './list.js'
import { Optional } from './optional.js'
import {
	Int32,
	Primitive,
	Timestamp,
	TimestampType,
	TzDate32Type,
	TzDateType,
	TzTimestamp,
} from './primitive.js'
import { Struct } from './struct.js'
import { Tagged } from './tagged.js'
import type { Value } from './value.js'

afterEach(() => vi.unstubAllGlobals())

test('projects ordinary values and empty temporal containers without Temporal', () => {
	vi.stubGlobal('Temporal', undefined)
	let row = new Struct({
		id: new Int32(7),
		missing: new Optional(null, new TimestampType()),
		times: new List([], new ListType(new TimestampType())),
	})
	expect(toJs(row)).toEqual({ id: 7, missing: null, times: [] })
	let tagged = new Tagged(new Timestamp(1n), 'event/time')
	expect(toJs(tagged)).toBe(tagged)
	for (let type of [new TzDateType(), new TzDate32Type()]) {
		let raw = new Primitive(
			{ value: { case: 'textValue', value: '2025-01-02,Asia/Tokyo' } },
			type
		)
		let decoded = fromYdb(raw.encode(), type.encode())
		expect(toJs(decoded)).toBe(decoded)
	}
})

test('uses the application Temporal when projecting a temporal cell, including through Array.map', () => {
	vi.stubGlobal('Temporal', undefined)
	let source = new Timestamp(1_234_567n)
	let decoded = fromYdb(source.encode(), source.type.encode())
	expect(decoded.encode()).toEqual(source.encode())
	expect(() => toJs(new List(decoded))).toThrow(/Temporal is not available.*application/)

	vi.stubGlobal('Temporal', AppTemporal)
	let values = [decoded, fromJs(new Date(1000))].map(toJs)
	expectTypeOf(toJs).parameters.toEqualTypeOf<[Value]>()
	expect(values[0]).toBeInstanceOf(AppTemporal.Instant)
	expect(values[0]).toHaveProperty('epochNanoseconds', 1_234_567_000n)
	expect(values[1]).toHaveProperty('epochNanoseconds', 1_000_000_000n)
})

test('timezone constructors require Temporal even for string input', () => {
	vi.stubGlobal('Temporal', undefined)
	expect(() => new TzTimestamp('2025-01-01T00:00:00.123456,UTC')).toThrow(
		/Temporal is not available.*application/
	)
})
