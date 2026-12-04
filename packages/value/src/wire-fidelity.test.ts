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
	Double,
	FloatType,
	Int32,
	Int32Type,
	Int64Type,
	TextType,
	Uint64Type,
	Uuid,
} from './primitive.js'
import { StructType } from './struct.js'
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

test('preserves unknown protobuf fields when forwarding primitive values', () => {
	for (let value of [new Int32(7), new Uuid('00112233-4455-6677-8899-aabbccddeeff')]) {
		// Protobuf field 100 is unknown to this schema. Its varint payload is 123.
		let bytes = Uint8Array.from([
			...toBinary(Ydb.ValueSchema, value.encode()),
			0xa0,
			0x06,
			0x7b,
		])
		let wire = fromBinary(Ydb.ValueSchema, bytes)
		let decoded = fromYdb(wire, value.type.encode())
		expect(toBinary(Ydb.ValueSchema, decoded.encode())).toEqual(bytes)
	}
})

test('detaches an empty unknown-field array when decoding a UUID', () => {
	let uuid = new Uuid('00112233-4455-6677-8899-aabbccddeeff')
	let bytes = toBinary(Ydb.ValueSchema, uuid.encode())
	let source = fromBinary(Ydb.ValueSchema, Uint8Array.from([...bytes, 0xa0, 0x06, 0x7b]))
	let fields = source.$unknown!
	let field = fields.pop()!
	let decoded = fromYdb(source, uuid.type.encode())
	fields.push(field)
	expect(toBinary(Ydb.ValueSchema, decoded.encode())).toEqual(bytes)
})

test('retains unknown fields on Double cells in a typed list', () => {
	let item = new Double(1.25)
	let bytes = Uint8Array.from([...toBinary(Ydb.ValueSchema, item.encode()), 0xa0, 0x06, 0x7b])
	let wire = create(Ydb.ValueSchema, { items: [fromBinary(Ydb.ValueSchema, bytes)] })
	let list = fromYdb(wire, new ListType(item.type).encode()) as List
	expect(list.items[0]).toBeInstanceOf(Double)
	expect(toBinary(Ydb.ValueSchema, list.encode().items[0]!)).toEqual(bytes)
})

test('retains the original scalar and unknown bytes when its source message is reused', () => {
	let value = new Int32(7)
	let bytes = Uint8Array.from([
		...toBinary(Ydb.ValueSchema, value.encode()),
		0xa0,
		0x06,
		0x7b,
		0xaa,
		0x06,
		0x02,
		0x41,
		0x42,
	])
	let source = fromBinary(Ydb.ValueSchema, bytes.slice())
	let decoded = fromYdb(source, value.type.encode())
	source.value = { case: 'int32Value', value: 9 }
	for (let field of source.$unknown!) field.data.fill(0)
	source.$unknown!.length = 0
	expect(toJs(decoded)).toBe(7)
	expect(toBinary(Ydb.ValueSchema, decoded.encode())).toEqual(bytes)
})

test('forwarding unknown fields preserves the existing byte view of a String value', () => {
	let value = new Bytes(Uint8Array.of(1, 2, 3))
	let wire = fromBinary(
		Ydb.ValueSchema,
		Uint8Array.from([...toBinary(Ydb.ValueSchema, value.encode()), 0xa0, 0x06, 0x7b])
	)
	let decoded = fromYdb(wire, value.type.encode())
	expect(toJs(decoded)).toBe(wire.value.value)
	expect(decoded.encode().value.value).toBe(wire.value.value)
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

test('converts Date, bytes and typed values inside lists by the same rules as standalone inputs', () => {
	let date = new globalThis.Date('2025-01-02T03:04:05.001Z')
	for (let values of [[date], [Uint8Array.of(12, 13)], [new Int32(42)]]) {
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
