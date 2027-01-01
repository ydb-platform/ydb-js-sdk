import { type Fragment, type UnsafeString, fragment, join, unsafe } from '@ydbjs/query'
import { Utf8 } from '@ydbjs/value/primitive'

import { entries } from './schema.js'
import type { JsonFilter } from './types.js'

// YDB drops the backslash on unknown escapes. Reject them rather than checking a different key.
let quotedEscape = /\\(?:["'\\/bfnrt]|u(?![dD][89a-fA-F])[a-fA-F0-9]{4})/
let component = new RegExp(
	`[a-zA-Z_][a-zA-Z0-9_$]*|"(?:[^"\\\\]|${quotedEscape.source})*"|'(?:[^'\\\\]|${quotedEscape.source})*'`
)
let memberPath = new RegExp(`^(?:${component.source})(?:\\.(?:${component.source}))*$`)

function validatePath(value: string) {
	if (!value.isWellFormed() || /\p{Cc}/u.test(value) || !memberPath.test(value)) {
		throw new TypeError('Expected a relative JSON path such as tenant.id or "tenant.id"')
	}
}

// YQL requires a literal path. Allow only member access, never JSONPath expressions.
function jsonMemberPath(value: string, mode: 'scalar' | 'exists' | 'string') {
	let member = '$.' + escJsonPathKey(value)

	if (mode === 'scalar') {
		return unsafe(`'${member}'`)
	}

	let predicate = mode === 'string' ? ' ? (@ == $expected)' : ''

	return unsafe(`'strict ${member}${predicate}'`)
}

export function escJsonPathKey(value: string): string {
	// JSONPath is parsed after YQL has unescaped the surrounding string literal.
	return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replaceAll('\0', '\\x00')
}

function comparison(input: unknown): JsonFilter[string] {
	if (typeof input === 'string' && input.isWellFormed()) {
		return input
	}

	let terms = entries(input, 'JSON comparison')
	if (terms.length === 1) {
		let [op, value] = terms[0]!

		if (op === 'exists' && typeof value === 'boolean') {
			return { exists: value }
		}

		if (op === 'textEquals' && typeof value === 'string' && value.isWellFormed()) {
			return { textEquals: value }
		}
	}

	throw new TypeError('Expected a JSON string, { exists: boolean } or { textEquals: string }')
}

function jsonEntries(input: unknown) {
	let terms = entries(input, 'JSON filter')
	if (!terms.length) {
		throw new TypeError('Expected a non-empty JSON filter')
	}

	// Interpreting { jsonPath, eq } as two member names would silently change its meaning.
	if (
		terms.some(([key, value]) => key === 'jsonPath' && typeof value === 'string') &&
		terms.some(
			([key, value]) => ['eq', 'stringEquals'].includes(key) && typeof value === 'string'
		)
	) {
		throw new TypeError('Use { [path]: value } or quote the literal member name "jsonPath"')
	}

	return terms.map(([path, value]) => {
		validatePath(path)

		return [path, comparison(value)] as const
	})
}

/** Validate and snapshot JSON predicates before requesting embeddings. */
export function jsonFilter(input: JsonFilter): JsonFilter {
	return Object.fromEntries(jsonEntries(input))
}

type Column = UnsafeString | Fragment

function compare(column: Column, path: string, value: JsonFilter[string]) {
	if (typeof value === 'string') {
		let literal = jsonMemberPath(path, 'string')

		return fragment`COALESCE(JSON_EXISTS(${column}, ${literal} PASSING ${new Utf8(value)} AS expected FALSE ON ERROR), false)`
	}

	if (Object.hasOwn(value, 'textEquals') && value.textEquals !== undefined) {
		return fragment`JSON_VALUE(${column}, ${jsonMemberPath(path, 'scalar')}) = ${new Utf8(value.textEquals)}`
	}

	let literal = jsonMemberPath(path, 'exists')
	let present = fragment`COALESCE(JSON_EXISTS(${column}, ${literal} FALSE ON ERROR), false)`

	return value.exists ? present : fragment`NOT ${present}`
}

export function jsonComparison(column: Column, input: unknown) {
	let terms = jsonEntries(input).map(([path, value]) => compare(column, path, value))

	return join(terms, ' AND ')
}
