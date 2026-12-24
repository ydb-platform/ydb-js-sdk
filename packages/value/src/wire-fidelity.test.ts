import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import * as Ydb from '@ydbjs/api/value'
import { expect, test } from 'vitest'

import { Dict, DictType } from './dict.js'
import { type JSValue, fromJs, fromYdb, toJs } from './index.js'
import { List, ListType } from './list.js'
import { Null, NullType } from './null.js'
import { Optional, OptionalType } from './optional.js'
import {
	Bytes,
	FloatType,
	Int32,
	Int32Type,
	Int64Type,
	Text,
	TextType,
	Uint64Type,
	Uuid,
} from './primitive.js'
import { Struct, StructType } from './struct.js'
import { TupleType } from './tuple.js'
import type { Type } from './type.js'
import type { Value } from './value.js'

function roundTrip(value: Value) {
	return fromYdb(
		fromBinary(Ydb.ValueSchema, toBinary(Ydb.ValueSchema, value.encode())),
		value.type.encode()
	)
}

test('retains both UUID words after decoding and sending the value again', () => {
	for (let text of [
		'01234567-89ab-cdef-8123-456789abcdef',
		'00000000-0000-0000-0000-000000000000',
	]) {
		let original = new Uuid(text)
		let decoded = roundTrip(original)
		expect(decoded.encode()).toEqual(original.encode())
		expect(toJs(roundTrip(decoded))).toBe(text)
	}
})

test('re-encodes the Int32 captured before its source oneof was reused', () => {
	let original = new Int32(7)
	let binary = toBinary(Ydb.ValueSchema, original.encode())
	let raw = fromBinary(Ydb.ValueSchema, binary)
	let decoded = fromYdb(raw, original.type.encode())
	if (raw.value.case !== 'int32Value') throw new Error('Expected Int32')
	raw.value.value = 9
	raw.value = { case: 'textValue', value: 'next row' }
	expect(toJs(decoded)).toBe(7)
	expect(toBinary(Ydb.ValueSchema, decoded.encode())).toEqual(binary)
})

test('keeps the original byte view when its source oneof receives another view', () => {
	let view = Uint8Array.of(0, 7, 0).subarray(1, 2)
	let original = new Bytes(view)
	let raw = original.encode()
	let decoded = fromYdb(raw, original.type.encode())
	if (raw.value.case !== 'bytesValue') throw new Error('Expected Bytes')
	raw.value.value = Uint8Array.of(9)
	expect(toJs(decoded)).toBe(view)
	expect(decoded.encode().value.value).toBe(view)
})

test('decoding snapshots the UUID words when a caller reuses the protobuf message', () => {
	let id = new Uuid('01234567-89ab-cdef-8123-456789abcdef')
	let wire = fromBinary(Ydb.ValueSchema, toBinary(Ydb.ValueSchema, id.encode()))
	let decoded = fromYdb(wire, id.type.encode())
	if (wire.value.case !== 'low128') throw new Error('Expected UUID low word')
	wire.value.value = 0n
	wire.high128 = 0n
	expect(decoded.encode()).toEqual(id.encode())
	expect(toJs(fromYdb(decoded.encode(), id.type.encode()))).toBe(
		'01234567-89ab-cdef-8123-456789abcdef'
	)
})

test('distinguishes present null-like values across nested optional levels', () => {
	for (let depth of [1, 2, 3]) {
		for (let absent of [-1, ...Array.from({ length: depth }, (_, i) => i)]) {
			let type: Type = new Int32Type()
			let value: Value = new Int32(42)
			for (let level = depth - 1; level >= 0; level--) {
				value = new Optional(level === absent ? null : value, type)
				type = value.type
			}
			let wire = value.encode()
			for (let level = 0; level < absent; level++) {
				expect(wire.value.case).toBe('nestedValue')
				if (wire.value.case !== 'nestedValue') throw new Error('Expected nested optional')
				wire = wire.value.value
			}
			expect(wire.value.case).toBe(absent === -1 ? 'int32Value' : 'nullFlagValue')
			let decoded = roundTrip(value)
			expect(toJs(decoded)).toBe(absent === -1 ? 42 : null)
			if (absent === 0) continue
			expect(decoded.type.encode()).toEqual(value.type.encode())
			expect(decoded.encode()).toEqual(value.encode())
		}
	}
	let presentNull = new Optional(new Null())
	expect(presentNull.encode().value.case).toBe('nestedValue')
	expect(roundTrip(presentNull).encode()).toEqual(presentNull.encode())
})

test('retains declared schemas in empty containers without changing untyped empty construction', () => {
	let rowType = new StructType(
		['b', 'a'],
		[new OptionalType(new TextType()), new Int32Type()],
		true
	)
	let itemType = new TupleType([rowType, new ListType(new Int32Type())])
	let listType = new ListType(itemType)
	let dictType = new DictType(new TextType(), listType)
	let empty = create(Ydb.ValueSchema)
	let list = fromYdb(empty, listType.encode())
	let dict = fromYdb(empty, dictType.encode())
	expect(list).toBeInstanceOf(List)
	expect(dict).toBeInstanceOf(Dict)
	expect(list.type.encode()).toEqual(listType.encode())
	expect(dict.type.encode()).toEqual(dictType.encode())
	expect(toJs(roundTrip(list))).toEqual([])
	expect(toJs(roundTrip(dict))).toEqual(new Map())
	expect(new List().type.item).toBeInstanceOf(NullType)
	expect(new Dict().type.key).toBeInstanceOf(NullType)
})

test('keeps declared element types when the final list or dict item is absent', () => {
	let optional = new OptionalType(new Int32Type())
	let present = new Int32(7).encode()
	let absent = new Null().encode()
	let sourceList = create(Ydb.ValueSchema, { items: [present, absent] })
	let listType = new ListType(optional)
	let list = fromYdb(sourceList, listType.encode())
	expect(list.type.encode()).toEqual(listType.encode())
	expect(list.encode()).toEqual(sourceList)
	expect(toJs(roundTrip(list))).toEqual([7, null])
	let sourceDict = create(Ydb.ValueSchema, {
		pairs: [
			{ key: new Int32(1).encode(), payload: present },
			{ key: new Int32(2).encode(), payload: absent },
		],
	})
	let dictType = new DictType(new Int32Type(), optional)
	let dict = fromYdb(sourceDict, dictType.encode())
	expect(dict.type.encode()).toEqual(dictType.encode())
	expect(dict.encode()).toEqual(sourceDict)
	expect(toJs(roundTrip(dict))).toEqual(
		new Map([
			[1, 7],
			[2, null],
		])
	)
})

test('rejects list rows with different field names even when all cells are Int32', () => {
	let rows = [fromJs({ id: 1, cost: 120 }), fromJs({ id: 2, qty: 3 })]
	expect(() => new List(...rows)).toThrow(
		'List item 1: expected type Struct<cost:Int32,id:Int32>, got Struct<id:Int32,qty:Int32>'
	)
})

test('rejects map values with different field names before encoding', () => {
	let products = new Map<number, JSValue>([
		[11, { id: 1, cost: 120 }],
		[22, { id: 2, qty: 3 }],
	])
	expect(() => fromJs(products)).toThrow(/Dict value 1/)
})

test('checks nested types and field positions in lists, dictionaries and declared structs', () => {
	let fields = { id: new Int32(1), qty: new Int32(120) }
	let reversed = new StructType(['qty', 'id'], [new Int32Type(), new Int32Type()], true)
	let mismatches: [Value, Value][] = [
		[new Int32(1), new Text('one')],
		[new Optional(new Int32(1)), new Optional(new Text('one'))],
		[new List(new Int32(1)), new List(new Text('one'))],
		[new Struct(fields), new Struct(fields, reversed)],
		[fromJs({ a: 1 }), fromJs({ b: 2 })],
	]
	for (let [left, right] of mismatches) {
		expect(() => new List(left, right)).toThrow(TypeError)
		expect(() => new Dict([left, new Int32(1)], [right, new Int32(2)])).toThrow(/Dict key 1/)
		expect(() => new Dict([new Int32(1), left], [new Int32(2), right])).toThrow(/Dict value 1/)
		let type = new StructType(['value'], [left.type])
		expect(() => new Struct({ value: right }, type)).toThrow(TypeError)
	}
})

test('rejects incompatible nested fields before applying a shared record schema', () => {
	expect(() => fromJs([{ payload: { a: 1 } }, { payload: { b: 2 } }])).toThrow(
		/Struct field payload/
	)
})

test('distinguishes an explicit Null from a missing optional field in record arrays', () => {
	expect(() => fromJs([{ qty: 3 }, { qty: null }])).toThrow(TypeError)
	expect(() => fromJs([{ qty: null }, { qty: 3 }])).toThrow(TypeError)
	expect(toJs(roundTrip(fromJs([{ qty: 3 }, {}])))).toEqual([{ qty: 3 }, { qty: null }])
})

test('keeps wire field order for a struct in a declared collection', () => {
	let type = new ListType(
		new StructType(['z', 'a'], [new Int32Type(), new OptionalType(new TextType())], true)
	)
	let wire = create(Ydb.ValueSchema, {
		items: [{ items: [new Int32(7).encode(), new Null().encode()] }],
	})
	let list = fromYdb(wire, type.encode())
	expect(list.type.encode()).toEqual(type.encode())
	expect(list.encode()).toEqual(wire)
	expect(toJs(roundTrip(list))).toEqual([{ z: 7, a: null }])
})

test('infers existing empty numeric typed arrays from their element type', () => {
	for (let [array, type] of [
		[new Float32Array(), new FloatType()],
		[new BigInt64Array(), new Int64Type()],
		[new BigUint64Array(), new Uint64Type()],
	] as const) {
		let v = fromJs(array as unknown as JSValue)
		expect(v.type.encode()).toEqual(new ListType(type).encode())
		expect(roundTrip(v).type.encode()).toEqual(v.type.encode())
	}
})

test('converts list elements by the same rules as standalone inputs', () => {
	let date = new globalThis.Date('2025-01-02T03:04:05.001Z')
	for (let values of [
		[date],
		[Uint8Array.of(12, 13)],
		[new Int32(42)],
		[new Map([['a', 1]])],
		[new Set([1, 'a'])],
	]) {
		let first = values[0]!
		let v = fromJs(values as JSValue)
		expect(v.type.encode()).toEqual(new ListType(fromJs(first as JSValue).type).encode())
		expect(toJs(roundTrip(v))).toEqual([toJs(fromJs(first as JSValue))])
	}
	let sparse = roundTrip(fromJs([{ a: 1 }, { b: 2 }]))
	let projected = toJs(sparse)
	expect(projected).toEqual([
		{ a: 1, b: null },
		{ a: null, b: 2 },
	])
})
