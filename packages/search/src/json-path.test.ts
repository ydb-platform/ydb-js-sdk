import { expect, test } from 'vitest'
import { fragment, unsafe } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import { OptionalType } from '@ydbjs/value/optional'
import { JsonType, Utf8, Utf8Type } from '@ydbjs/value/primitive'

import { filter } from './filter.ts'
import { escJsonPathKey, jsonFilter } from './json-path.ts'
import { Schema } from './schema.ts'
import type { Filter } from './types.ts'

test('preserves a JSON path with no SQL string escapes', () => {
	expect(escJsonPathKey('source')).toBe('source')
	expect(escJsonPathKey('a.b.c')).toBe('a.b.c')
})

test('escapes a single embedded quote', () => {
	expect(escJsonPathKey("o'reilly")).toBe(String.raw`o\'reilly`)
})

test('escapes every quote when several are present', () => {
	expect(escJsonPathKey("''")).toBe(String.raw`\'\'`)
	expect(escJsonPathKey("a'b'c")).toBe(String.raw`a\'b\'c`)
})

test('escapes literal backslashes', () => {
	expect(escJsonPathKey(String.raw`a\b\c`)).toBe(String.raw`a\\b\\c`)
	expect(escJsonPathKey('\\')).toBe('\\\\')
})

test('escapes a backslash followed by a quote', () => {
	expect(escJsonPathKey(String.raw`a\'b`)).toBe(String.raw`a\\\'b`)
})

test('escapes NUL without changing a literal escape sequence', () => {
	expect(escJsonPathKey('a\0b')).toBe(String.raw`a\x00b`)
	expect(escJsonPathKey(String.raw`a\x00b`)).toBe(String.raw`a\\x00b`)
})

test('handles an empty string', () => {
	expect(escJsonPathKey('')).toBe('')
})

test('jsonFilter validates and snapshots a map before requesting embeddings', () => {
	let input = { 'tenant.id': { textEquals: 'abc' }, skillScope: { exists: false } }
	let snapshot = jsonFilter(input)
	input['tenant.id'].textEquals = 'changed'
	input.skillScope.exists = true

	expect(snapshot).toEqual({ 'tenant.id': { textEquals: 'abc' }, skillScope: { exists: false } })
	expect(() => jsonFilter({ 'tenant.*': 'abc' })).toThrow(/relative JSON path/)
	expect(() => jsonFilter({ source: '\ud800' })).toThrow(TypeError)
})

let fields = {
	id: new Utf8Type(),
	metadata: new JsonType(),
	extra: new OptionalType(new JsonType()),
	body: new Utf8Type(),
}

let schema = new Schema({
	table: 'docs',
	primaryKey: ['id'],
	fields,
	columns: { metadata: 'doc-meta' },
})

test('several members use one mapped JSON column with strict and explicit text equality', () => {
	let value = "doc's shelf"
	let condition: Filter<typeof fields> = {
		metadata: { 'tenant.id': value, skillScope: { exists: false } },
		extra: { '"tenant.id"': { textEquals: 'other' } },
	}

	let { text, params } = compileFragment(filter(schema, condition))

	expect(text).toContain(
		"JSON_EXISTS(`doc-meta`, 'strict $.tenant.id ? (@ == $expected)' PASSING $p0 AS expected"
	)
	expect(text).toContain(
		"AND NOT COALESCE(JSON_EXISTS(`doc-meta`, 'strict $.skillScope' FALSE ON ERROR)"
	)
	expect(text).toContain(`JSON_VALUE(\`extra\`, '$."tenant.id"') = $p1`)
	expect(text).not.toContain(value)
	expect(params).toEqual({ $p0: new Utf8(value), $p1: new Utf8('other') })
})

test('filters reject malformed JSON maps and unsupported comparisons without dropping terms', () => {
	for (let metadata of [
		null,
		{},
		[],
		'x',
		{ source: 1 },
		{ source: null },
		{ source: undefined },
		{ source: { eq: 'docs' } },
		{ source: { exists: 1 } },
		{ source: {} },
		{ source: { exists: false, textEquals: 'x' } },
		{ source: { exists: true, ignored: true } },
		{ source: { textEquals: false } },
		{ jsonPath: 'source', eq: 'docs' },
		{ jsonPath: 'source', stringEquals: 'docs' },
		{ source: unsafe('true') },
		{ source: fragment`true` },
		{ '': 'docs' },
		{ '*': 'docs' },
		{ 'team..name': 'docs' },
		{ 'tenant.id == "guest"': 'true' },
		{ 'tenant.type()': 'object' },
		{ 'team[0]': 'docs' },
		{ '"unterminated': 'docs' },
		{ [String.raw`"a\q"`]: 'x' },
		{ [String.raw`"a\x"`]: 'x' },
		{ [String.raw`"a\uZZZZ"`]: 'x' },
		{ [String.raw`"a\uD800"`]: 'x' },
	]) {
		expect(() => filter(schema, { metadata })).toThrow(TypeError)
	}

	// @ts-expect-error JSON comparisons cannot target a text column.
	let invalid: Filter<typeof fields> = { body: { tag: 'docs' } }

	expect(() => filter(schema, invalid)).toThrow(TypeError)
	expect(() =>
		filter(schema, { $not: { metadata: { tag: 'docs' } } }, { excluded: ['metadata'] })
	).toThrow(/Cannot filter/)
})
