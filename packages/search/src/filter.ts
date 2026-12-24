import type { Type, Value } from '@ydbjs/value'
import { List, ListType } from '@ydbjs/value/list'
import { OptionalType } from '@ydbjs/value/optional'
import { BoolType, JsonType, Primitive } from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'

import { type Schema, base, object, quote } from './schema.js'
import { scalar } from './values.js'

let operators = { ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const

export class Parameters {
	readonly values: Record<string, Value> = Object.create(null)
	#count = 0

	add(value: Value) {
		let key = 'p' + this.#count++
		this.values[key] = value

		return '$' + key
	}

	declarations() {
		return Object.entries(this.values)
			.map(([name, value]) => {
				return 'DECLARE $' + name + ' AS ' + typeToString(value.type) + ';'
			})
			.join('\n')
	}
}

function comparison(params: Parameters, name: string, type: Type, value: unknown) {
	let column = quote(name)
	let item = base(type)

	if (value === null) {
		if (!(type instanceof OptionalType)) {
			throw new TypeError(`"${name}" is not nullable`)
		}

		return `${column} IS NULL`
	}

	if (typeof value !== 'object' || value instanceof Primitive) {
		return `${column} = ${params.add(scalar(item, value))}`
	}

	object(value, name)
	let terms: string[] = []
	let keys = Object.keys(value)

	if (
		!keys.length ||
		(keys.length > 1 && (keys.includes('ne') || keys.includes('in'))) ||
		('gt' in value && 'gte' in value) ||
		('lt' in value && 'lte' in value)
	) {
		throw new TypeError(`Invalid comparison for "${name}"`)
	}

	for (let [op, arg] of Object.entries(value)) {
		if (op === 'in') {
			if (!Array.isArray(arg) || !arg.length) {
				throw new TypeError('in requires a non-empty array')
			}

			let list = new List(
				arg.map((entry) => {
					return scalar(item, entry)
				}),
				new ListType(item)
			)

			terms.push(`${column} IN ${params.add(list)}`)
		} else if (op === 'ne' && arg === null && type instanceof OptionalType) {
			terms.push(`${column} IS NOT NULL`)
		} else {
			if (!Object.hasOwn(operators, op) || (op !== 'ne' && item instanceof BoolType)) {
				throw new TypeError(`Invalid operator "${op}" for "${name}"`)
			}

			terms.push(
				`${column} ${operators[op as keyof typeof operators]} ${params.add(scalar(item, arg))}`
			)
		}
	}

	return '(' + terms.join(' AND ') + ')'
}

export function filter(
	schema: Schema,
	params: Parameters,
	expression: unknown,
	excluded: readonly string[] = [],
	depth = 0
): string {
	if (depth >= 32) {
		throw new RangeError('Filters support at most 32 nested conditions')
	}

	object(expression, 'filter')
	let terms: string[] = []

	for (let [name, value] of Object.entries(expression)) {
		if (name === '$and' || name === '$or') {
			if (!Array.isArray(value) || !value.length) {
				throw new TypeError(`${name} requires a non-empty array of filters`)
			}

			let branches = Array.from(value, (child) => {
				return filter(schema, params, child, excluded, depth + 1)
			})

			terms.push('(' + branches.join(name === '$and' ? ' AND ' : ' OR ') + ')')
		} else if (name === '$not') {
			terms.push('NOT ' + filter(schema, params, value, excluded, depth + 1))
		} else {
			let type = schema.columns.get(name)

			if (
				!type ||
				schema.vectors.has(name) ||
				base(type) instanceof JsonType ||
				excluded.includes(name)
			) {
				throw new TypeError(`Cannot filter on "${name}" in this search`)
			}

			terms.push(comparison(params, name, type, value))
		}
	}

	if (!terms.length) {
		throw new TypeError('Omit filter instead of passing an empty condition')
	}

	return '(' + terms.join(' AND ') + ')'
}

export function prefix(
	schema: Schema,
	params: Parameters,
	keys: readonly string[],
	input: unknown
) {
	if (!keys.length) {
		if (input !== undefined) {
			throw new TypeError('A global index does not take a prefix')
		}

		return []
	}

	object(input, 'prefix')
	if (
		keys.length !== Object.keys(input).length ||
		keys.some((name) => {
			return !Object.hasOwn(input, name)
		})
	) {
		throw new TypeError('Expected exactly these prefix fields: ' + keys.join(', '))
	}

	return keys.map((name) => {
		return quote(name) + ' = ' + params.add(scalar(schema.columns.get(name)!, input[name]))
	})
}
