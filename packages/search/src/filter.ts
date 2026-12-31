import { type Fragment, type UnsafeString, fragment, join } from '@ydbjs/query'
import type { Type } from '@ydbjs/value'
import { List, ListType } from '@ydbjs/value/list'
import { OptionalType } from '@ydbjs/value/optional'
import { BoolType, JsonType, Primitive, TextType, Utf8Type } from '@ydbjs/value/primitive'

import { jsonComparison } from './json-path.js'
import { type Schema, base, entries, object, quote } from './schema.js'
import { scalar } from './values.js'

function operator(op: string) {
	switch (op) {
		case 'ne':
			return fragment`!=`
		case 'gt':
			return fragment`>`
		case 'gte':
			return fragment`>=`
		case 'lt':
			return fragment`<`
		case 'lte':
			return fragment`<=`
		default:
			throw new TypeError(`Invalid comparison operator "${op}"`)
	}
}

function mapList<T>(input: unknown, name: string, convert: (entry: unknown) => T): T[] {
	if (
		!Array.isArray(input) ||
		!input.length ||
		Reflect.ownKeys(input).length !== input.length + 1
	) {
		throw new TypeError(`${name} requires a non-empty array without extra properties`)
	}

	let result: T[] = []
	for (let i = 0; i < input.length; i++) {
		let property = Object.getOwnPropertyDescriptor(input, i)
		if (!property?.enumerable || !('value' in property)) {
			throw new TypeError(`${name} requires a dense array of data values`)
		}

		result.push(convert(property.value))
	}

	return result
}

type Column = UnsafeString | Fragment

function comparison(column: Column, name: string, type: Type, value: unknown, range = false) {
	let item = base(type)

	if (item instanceof JsonType) {
		return jsonComparison(column, value)
	}

	if (value === null) {
		if (!(type instanceof OptionalType)) {
			throw new TypeError(`"${name}" is not nullable`)
		}

		return fragment`${column} IS NULL`
	}

	if (typeof value !== 'object' || value instanceof Primitive) {
		return fragment`${column} = ${scalar(item, value)}`
	}

	let comparisons = entries(value, name)
	let keys = comparisons.map(([op]) => op)

	if (
		!keys.length ||
		((range || keys.length > 1) && (keys.includes('ne') || keys.includes('in'))) ||
		(keys.includes('gt') && keys.includes('gte')) ||
		(keys.includes('lt') && keys.includes('lte'))
	) {
		throw new TypeError(`Invalid comparison for "${name}"`)
	}

	let terms = comparisons.map(([op, arg]) => {
		if (op === 'in') {
			let values = mapList(arg, op, (entry) => scalar(item, entry))

			return fragment`${column} IN ${new List(values, new ListType(item))}`
		}

		if (op === 'ne' && arg === null && type instanceof OptionalType) {
			return fragment`${column} IS NOT NULL`
		}

		if (op !== 'ne' && item instanceof BoolType) {
			throw new TypeError(`Invalid operator "${op}" for "${name}"`)
		}

		return fragment`${column} ${operator(op)} ${scalar(item, arg)}`
	})

	return fragment`(${join(terms, ' AND ')})`
}

export function keyRange(schema: Schema, input: unknown): Fragment {
	let values = new Map(entries(input, 'key range'))
	let names = schema.primaryKey.slice(0, values.size)

	if (!names.length || names.length !== values.size || names.some((name) => !values.has(name))) {
		throw new TypeError(
			`Expected a non-empty prefix of the primary key (${schema.primaryKey.join(', ')})`
		)
	}

	let conditions = names.map((name, i) => {
		let type = schema.columns.get(name)!
		let column = schema.column(name)
		let value = values.get(name)

		if (i === names.length - 1) {
			return comparison(column, name, type, value, true)
		}

		return fragment`${column} = ${scalar(type, value)}`
	})

	return join(conditions, ' AND ')
}

type FilterOptions = {
	alias?: string
	excluded?: readonly string[]
	mode?: 'fulltext' | 'hybrid'
	fields?: Set<string>
}

export function filter(
	schema: Schema,
	expression: unknown,
	{ excluded = [], alias, mode, fields }: FilterOptions = {}
): Fragment {
	let qualifier = alias === undefined ? undefined : quote(alias)

	function visit(input: unknown, depth: number): Fragment {
		if (depth >= 32) {
			throw new RangeError('Filters support at most 32 nested conditions')
		}

		let terms = entries(input, 'filter').map(([name, value]): Fragment => {
			if (name === '$and' || name === '$or') {
				let branches = mapList(value, name, (child) => visit(child, depth + 1))

				return fragment`(${join(branches, name === '$and' ? ' AND ' : ' OR ')})`
			}

			if (name === '$not') {
				return fragment`NOT ${visit(value, depth + 1)}`
			}

			let type = schema.columns.get(name)
			if (!type || schema.vectors.has(name) || excluded.includes(name)) {
				throw new TypeError(`Cannot filter on "${name}" in this search`)
			}

			if (mode && name === schema.primaryKey[0]) {
				if (
					mode === 'fulltext' &&
					schema.primaryKey.length === 1 &&
					!(type instanceof Utf8Type || type instanceof TextType)
				) {
					throw new TypeError(
						`Cannot filter BM25 results on "${name}". YDB may ignore filters on a single integer primary key (KIKIMR-28605).`
					)
				}

				if (
					mode === 'hybrid' &&
					value &&
					typeof value === 'object' &&
					Object.hasOwn(value, 'in')
				) {
					throw new TypeError(
						`Hybrid search does not support "in" on the first primary key column "${name}". Use $or with equality conditions.`
					)
				}
			}

			fields?.add(name)
			let column = schema.column(name)

			return comparison(
				qualifier ? fragment`${qualifier}.${column}` : column,
				name,
				type,
				value
			)
		})

		if (!terms.length) {
			throw new TypeError('Omit filter instead of passing an empty condition')
		}

		return fragment`(${join(terms, ' AND ')})`
	}

	return visit(expression, 0)
}

export function prefix(schema: Schema, keys: readonly string[], input: unknown): Fragment[] {
	if (!keys.length) {
		if (input !== undefined) {
			throw new TypeError('A global index does not take a prefix')
		}

		return []
	}

	object(input, 'prefix')
	if (
		keys.length !== Object.keys(input).length ||
		keys.some((name) => !Object.hasOwn(input, name))
	) {
		throw new TypeError(`Expected exactly these prefix fields: ${keys.join(', ')}`)
	}

	return keys.map((name) => {
		let value = scalar(schema.columns.get(name)!, input[name])

		return fragment`${schema.column(name)} = ${value}`
	})
}
