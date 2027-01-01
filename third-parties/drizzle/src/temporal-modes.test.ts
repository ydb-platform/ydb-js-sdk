import { fromYdb, toJs } from '@ydbjs/value'
import { Timestamp64 } from '@ydbjs/value/primitive'
import { expect, test } from 'vitest'

import { date, date32, datetime, datetime64, timestamp, timestamp64, ydbTable } from './core.ts'

test('UTC temporal codecs reject ambiguous or lossy inputs', () => {
	let items = ydbTable('items', {
		d: date({ mode: 'date' }),
		d32: date32({ mode: 'string' }),
		dt: datetime({ mode: 'string' }),
		dt64: datetime64({ mode: 'date' }),
		ts: timestamp({ mode: 'string' }),
		ts64: timestamp64({ mode: 'date' }),
	})
	expect(() => items.d.mapToDriverValue(new Date(1))).toThrow(/midnight/u)
	expect(() => items.d32.mapToDriverValue('2000-09-10T01:00:00')).toThrow(/calendar date/u)
	expect(() => items.d32.mapToDriverValue('2025-02-29')).toThrow(RangeError)
	expect(() => items.dt.mapToDriverValue('2025-02-28T15:00:00.001Z')).toThrow(/precision/u)
	expect(() => items.dt64.mapToDriverValue(new Date(-1))).toThrow(/whole seconds/u)
	expect(() => items.ts.mapToDriverValue('2020-03-01T04:05:06')).toThrow(/offset/u)
	expect(() => items.ts.mapToDriverValue('2020-03-01T04:05:60Z')).toThrow(TypeError)
	expect(() => items.ts.mapToDriverValue('2020-03-01T04:05:06.123456001Z')).toThrow(/precision/u)
	expect(() => items.ts64.mapToDriverValue(new Date(NaN))).toThrow(RangeError)
	expect(() => items.ts64.mapToDriverValue('2020-03-01T04:05:06Z')).toThrow(TypeError)
})

test('Timestamp64 string round trips preserve microseconds and Date rounds down before the epoch', () => {
	let items = ydbTable('events', {
		text: timestamp64({ mode: 'string' }),
		js: timestamp64({ mode: 'date' }),
	})
	for (let [us, ms] of [
		[-4_611_669_897_600_000_000n, -4_611_669_897_600_000],
		[-1_001n, -2],
		[-1_000n, -1],
		[-1n, -1],
		[0n, 0],
		[1n, 0],
		[4_611_669_811_199_999_999n, 4_611_669_811_199_999],
	] as const) {
		let stamp = new Timestamp64(us)
		let native = toJs(fromYdb(stamp.encode(), stamp.type.encode()))
		let text = items.text.mapFromDriverValue(native)
		expect(items.text.mapToDriverValue(text).value).toBe(us)
		let asDate = items.js.mapFromDriverValue(native)
		expect(asDate.getTime()).toBe(ms)
	}
})
