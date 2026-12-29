import { fragment, identifier, join } from '@ydbjs/query'
import { List, ListType } from '@ydbjs/value/list'
import type { Primitive } from '@ydbjs/value/primitive'
import type { Struct } from '@ydbjs/value/struct'
import { Tuple } from '@ydbjs/value/tuple'

import { type Schema, entries } from './schema.js'
import { compositeToken, scalar } from './values.js'

export type EncodedKey = Primitive | Tuple<Primitive>

export function encodeKey(schema: Schema, input: unknown): EncodedKey {
	let names = schema.primaryKey
	if (names.length === 1) {
		return scalar(schema.columns.get(names[0]!)!, input)
	}

	let fields = new Map(entries(input, 'primary key'))
	if (fields.size !== names.length || names.some((name) => !fields.has(name))) {
		throw new TypeError(`Expected exactly these primary key fields: ${names.join(', ')}`)
	}

	return new Tuple(
		...names.map((name) => {
			return scalar(schema.columns.get(name)!, fields.get(name))
		})
	)
}

export function rowKey(schema: Schema, row: Struct) {
	let positions = schema.keyPositions
	if (positions.length === 1) {
		return row.items[positions[0]!] as Primitive
	}

	return new Tuple(...positions.map((i) => row.items[i] as Primitive))
}

export function resultKey(schema: Schema, row: unknown[]) {
	if (schema.primaryKey.length === 1) {
		return row[0]
	}

	let key: Record<string, unknown> = Object.create(null)
	for (let [i, name] of schema.primaryKey.entries()) {
		key[name] = row[i]
	}

	return key
}

export function keyToken(key: EncodedKey) {
	return key instanceof Tuple ? compositeToken(key.items, key.items.length) : key.value
}

export function resultToken(schema: Schema, row: unknown[]) {
	let size = schema.primaryKey.length
	return size === 1 ? row[0] : compositeToken(row, size)
}

export function resultValues(schema: Schema, row: unknown[]) {
	let parts = schema.primaryKey.map((name, i) => scalar(schema.columns.get(name)!, row[i]))
	return parts.length === 1 ? parts[0]! : new Tuple(...parts)
}

function keyList(keys: EncodedKey[]) {
	return new List(keys, new ListType(keys[0]!.type))
}

export function keyCondition(schema: Schema, keys: EncodedKey[]) {
	let columns = schema.columnList(schema.primaryKey)
	let key = schema.primaryKey.length === 1 ? columns : fragment`(${columns})`

	return fragment`${key} IN ${keyList(keys)}`
}

// ON makes YDB check for missing key columns at statement compilation.
export function deleteStatement(schema: Schema, keys: EncodedKey[]) {
	let columns = schema.primaryKey.map((name, i) => {
		let value =
			schema.primaryKey.length === 1
				? fragment`$key`
				: fragment`$key.${identifier(String(i))}`
		return fragment`${value} AS ${schema.column(name)}`
	})

	return fragment`DELETE FROM ${schema.tableId} ON SELECT * FROM AS_TABLE(
		ListMap(${keyList(keys)}, ($key) -> (AsStruct(${join(columns, ', ')})))
	)`
}
