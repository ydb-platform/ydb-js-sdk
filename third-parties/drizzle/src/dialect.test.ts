import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { compile } from './dialect.ts'

test('keeps YQL parameter positions after NULL in nested fragments', () => {
	let value = "null, '$p0'"
	let fragment = sql`${null}, ${value}, ${sql.param(null)}`
	expect(compile(sql`select ${fragment}, ${0}, ${false}`)).toEqual({
		sql: 'select null, $p0, null, $p1, $p2',
		params: [value, 0, false],
	})
})

test('rejects unbound placeholders before they reach the SDK', () => {
	let key = sql.placeholder('key')
	expect(() => compile(sql`select ${key}`)).toThrow(/placeholder/)
	expect(() => compile(sql`select ${sql.param(key)}`)).toThrow(/placeholder/)
})

test('does not silently stringify typed YDB parameters in inline mode', () => {
	let parameter = sql.param('value', { mapToDriverValue: (text) => ({ text }) })
	expect(() => compile(sql`select ${parameter}`.inlineParams())).toThrow(/inlineParams/)
})
