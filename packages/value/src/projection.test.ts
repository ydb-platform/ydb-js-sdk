import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import * as Ydb from '@ydbjs/api/value'
import { expect, test } from 'vitest'

import { fromJs, fromYdb, toJs } from './index.js'
import { typeToString } from './print.js'

test('empty typed arrays retain their known element type', () => {
	for (let [input, expected] of [
		[new Float32Array(), 'List<Float>'],
		[new Float64Array(), 'List<Double>'],
		[new BigInt64Array(), 'List<Int64>'],
		[new BigUint64Array(), 'List<Uint64>'],
	] as const) {
		let value = fromJs(input)
		expect(typeToString(value.type)).toBe(expected)
		expect(toJs(fromYdb(value.encode(), value.type.encode()))).toEqual([])
	}
})

test('preserves DyNumber schema and wire data when projected to JavaScript', () => {
	let type = create(Ydb.TypeSchema, {
		type: { case: 'typeId', value: Ydb.Type_PrimitiveTypeId.DYNUMBER },
	})
	let wire = create(Ydb.ValueSchema, { value: { case: 'textValue', value: '123.456' } })
	let decoded = fromYdb(fromBinary(Ydb.ValueSchema, toBinary(Ydb.ValueSchema, wire)), type)
	expect(decoded.type.encode()).toEqual(type)
	expect(decoded.encode()).toEqual(wire)
	expect(toJs(decoded)).toBe('123.456')
})
