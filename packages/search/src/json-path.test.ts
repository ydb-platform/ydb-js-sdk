import { expect, test } from 'vitest'
import { OptionalType } from '@ydbjs/value/optional'
import { JsonType, Utf8, Utf8Type } from '@ydbjs/value/primitive'

import { Parameters, filter } from './filter.ts'
import { escJsonPathKey, jsonEquals } from './json-path.ts'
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

test('JSON equality validates user input before a request is built', () => {
	expect(jsonEquals('tenant.id', 'abc')).toEqual({ jsonPath: 'tenant.id', eq: 'abc' })
	expect(() => jsonEquals('tenant.*', 'abc')).toThrow(/relative JSON path/)
	expect(() => jsonEquals('source', '\ud800')).toThrow(/string/)
})

let fields = {
	metadata: new JsonType(),
	extra: new OptionalType(new JsonType()),
	body: new Utf8Type(),
}

let schema = new Schema({
	table: 'docs',
	id: new Utf8Type(),
	fields,
	columns: { metadata: 'doc-meta' },
})

test('JSON equality binds text separately and respects the physical column name', () => {
	let params = new Parameters()
	let eq = "doc's shelf"

	let condition: Filter<typeof fields> = {
		metadata: { jsonPath: 'tenant.id', eq },
		extra: { jsonPath: '"tenant.id"', eq: 'other' },
	}

	let sql = filter(schema, params, condition)

	expect(sql).toContain("JSON_VALUE(`doc-meta`, '$.tenant.id') = $p0")
	expect(sql).toContain('JSON_VALUE(`extra`, \'$."tenant.id"\') = $p1')
	expect(sql).not.toContain(eq)

	expect(params.values).toEqual({ p0: new Utf8(eq), p1: new Utf8('other') })
})

test('JSON filters require an explicit scalar equality against a member path', () => {
	for (let metadata of [
		null,
		{},
		{ jsonPath: 'source' },
		{ jsonPath: 'source', eq: 1 },
		{ jsonPath: 'source', stringEquals: true },
		{ jsonPath: 'source', exists: 1 },
		{ jsonPath: 'source', exists: true, eq: '1' },
		{ jsonPath: 'source', eq: 'docs', ignored: true },
		{ jsonPath: '', eq: 'docs' },
		{ jsonPath: '*', eq: 'docs' },
		{ jsonPath: 'team..name', eq: 'docs' },
		{ jsonPath: 'tenant.id == "guest"', eq: 'true' },
		{ jsonPath: 'tenant.type()', eq: 'object' },
		{ jsonPath: 'team[0]', eq: 'docs' },
		{ jsonPath: '"unterminated', eq: 'docs' },
	]) {
		expect(() => filter(schema, new Parameters(), { metadata })).toThrow(TypeError)
	}

	let eq = { jsonPath: 'source', eq: 'docs' }

	// @ts-expect-error JSON comparisons cannot target a text column.
	let invalid: Filter<typeof fields> = { body: eq }

	expect(() => filter(schema, new Parameters(), invalid)).toThrow(TypeError)
	expect(() => filter(schema, new Parameters(), { metadata: eq }, ['metadata'])).toThrow(
		/Cannot filter/
	)
})
