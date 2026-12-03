import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { TZDate } from '@date-fns/tz'
import * as Ydb from '@ydbjs/api/value'
import { expect, test } from 'vitest'

import { type JSValue, fromJs, fromYdb, toJs } from './index.js'
import { Null, NullType } from './null.js'
import { List, ListType } from './list.js'
import { Dict, DictType } from './dict.js'
import { Optional, OptionalType } from './optional.js'
import { Int32Type, Text, TzTimestampType, Uuid } from './primitive.js'
import { Struct } from './struct.js'

test('keeps absent optional values as Null and projects sparse records to ordinary objects', () => {
	let missing = fromYdb(new Null().encode(), new OptionalType(new Int32Type()).encode())
	expect(missing).toBeInstanceOf(Null)
	expect(toJs(missing)).toBeNull()
	let optional = new OptionalType(new Int32Type())
	let absent = new Null().encode()
	let list = fromYdb(
		create(Ydb.ValueSchema, { items: [absent] }),
		new ListType(optional).encode()
	) as List
	let dict = fromYdb(
		create(Ydb.ValueSchema, { pairs: [{ key: absent, payload: absent }] }),
		new DictType(optional, optional).encode()
	) as Dict
	expect(list.items[0]).toBeInstanceOf(Null)
	expect(dict.pairs[0]![1]).toBeInstanceOf(Null)
	let rows = toJs(fromJs([{ a: 1 }, { b: 2 }])) as Array<unknown>
	expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype)
})

test('preserves the order of plain records interleaved with explicit structs of the same type', () => {
	let second = new Struct({ x: new Optional(new Text('second')) })
	let input = [{ x: 'first' }, second, { x: 'third' }]
	let list = fromJs(input as JSValue) as List
	let wire = fromBinary(Ydb.ValueSchema, toBinary(Ydb.ValueSchema, list.encode()))
	expect(toJs(fromYdb(wire, list.type.encode()))).toEqual([
		{ x: 'first' },
		{ x: 'second' },
		{ x: 'third' },
	])
	expect(list.items[1]).toBe(second)
})

test('keeps the previous empty-container fallback for unsupported wire schemas', () => {
	let pg = create(Ydb.TypeSchema, { type: { case: 'pgType', value: { typeName: 'text' } } })
	let wire = create(Ydb.ValueSchema)
	let list = fromYdb(
		wire,
		create(Ydb.TypeSchema, { type: { case: 'listType', value: { item: pg } } })
	) as List
	let dict = fromYdb(
		wire,
		create(Ydb.TypeSchema, { type: { case: 'dictType', value: { key: pg, payload: pg } } })
	) as Dict
	expect(list.type.item).toBeInstanceOf(NullType)
	expect(dict.type.key).toBeInstanceOf(NullType)
	expect(dict.type.value).toBeInstanceOf(NullType)
})

test('decoding snapshots the UUID words when a caller reuses the protobuf message', () => {
	let id = new Uuid('01234567-89ab-cdef-8123-456789abcdef')
	let wire = fromBinary(Ydb.ValueSchema, toBinary(Ydb.ValueSchema, id.encode()))
	let decoded = fromYdb(wire, id.type.encode())
	wire.value = { case: 'low128', value: 0n }
	wire.high128 = 0n
	expect(decoded.encode()).toEqual(id.encode())
	expect(toJs(fromYdb(decoded.encode(), id.type.encode()))).toBe(
		'01234567-89ab-cdef-8123-456789abcdef'
	)
})

test('reads zoned timestamps as TZDate using the declared zone and its DST disambiguation', () => {
	let type = new TzTimestampType().encode()
	for (let [text, zone, epoch] of [
		['2025-01-01T10:00:00.001000', 'Asia/Tokyo', Date.parse('2025-01-01T01:00:00.001Z')],
		[
			'2025-11-02T01:30:00.000000',
			'America/New_York',
			TZDate.tz('America/New_York', 2025, 10, 2, 1, 30).getTime(),
		],
		[
			'2025-03-09T02:30:00.000000',
			'America/New_York',
			TZDate.tz('America/New_York', 2025, 2, 9, 2, 30).getTime(),
		],
	] as const) {
		let wire = create(Ydb.ValueSchema, {
			value: { case: 'textValue', value: text + ',' + zone },
		})
		let tzDate = toJs(fromYdb(wire, type)) as TZDate
		expect(tzDate).toBeInstanceOf(TZDate)
		expect(tzDate.timeZone).toBe(zone)
		expect(tzDate.getTime()).toBe(epoch)
	}
})
