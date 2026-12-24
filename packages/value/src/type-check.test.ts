import { equals } from '@bufbuild/protobuf'
import * as Ydb from '@ydbjs/api/value'
import { expect, test } from 'vitest'

import { DictType } from './dict.js'
import { ListType } from './list.js'
import { NullType } from './null.js'
import { OptionalType } from './optional.js'
import { Int32Type, TextType, Utf8Type } from './primitive.js'
import { StructType } from './struct.js'
import { TupleType } from './tuple.js'
import { assertType } from './type-check.js'
import type { Type } from './type.js'

function schemas(): Type[] {
	let int = new Int32Type()
	let text = new TextType()
	return [
		int,
		text,
		new Utf8Type(),
		new NullType(),
		new OptionalType(int),
		new OptionalType(text),
		new ListType(int),
		new ListType(new OptionalType(int)),
		new DictType(int, text),
		new DictType(int, int),
		new DictType(text, int),
		new TupleType([]),
		new TupleType([int, text]),
		new TupleType([text, int]),
		new StructType([], []),
		new StructType(['a', 'b'], [int, text]),
		new StructType(['a', 'b'], [int, int]),
		new StructType(['b', 'a'], [int, int], true),
	]
}

function compatible(left: Type, right: Type): boolean {
	try {
		assertType(left, right, 'Value')
		return true
	} catch (error) {
		if (!(error instanceof TypeError)) throw error
		return false
	}
}

test('schema compatibility agrees with protobuf equality for independent types', () => {
	let expected = schemas()
	for (let left of schemas()) {
		for (let right of expected) {
			expect(compatible(left, right)).toBe(
				equals(Ydb.TypeSchema, left.encode(), right.encode())
			)
		}
	}
})
