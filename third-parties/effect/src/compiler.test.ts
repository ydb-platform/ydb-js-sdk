import { Uint64 } from '@ydbjs/value/primitive'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'
import { expect, test } from 'vitest'

import { bind, compiler } from './compiler.js'

let sql = Statement.make(Effect.die('Unexpected query execution'), compiler, [], undefined)

test('YQL identifiers are escaped and nested parameters share a single sequence', () => {
	let id = new Uint64(2n ** 63n)
	let name = "O'Reilly $p1"
	let condition = sql`id = ${id} AND name = ${name}`
	let [text, params] = sql`SELECT ${1} FROM ${sql('a\\b`c')} WHERE ${condition}`.compile()
	expect(text).toBe('SELECT $p0 FROM `a\\\\b``c` WHERE id = $p1 AND name = $p2')
	let values = bind(Object.freeze(params))
	expect(values).toEqual({ $p0: 1, $p1: id, $p2: name })
	expect(values['$p1']).toBe(id)
})

test('parameterized raw fragments cannot silently reuse generated parameter names', () => {
	let raw = sql.unsafe('SELECT $p0', [42])
	expect(raw.compile()).toEqual(['SELECT $p0', [42]])
	expect(() => sql`${raw}, ${1}`.compile()).toThrow(/sql.unsafe/)
	expect(() => sql`${raw} UNION ALL ${raw}`.compile()).toThrow(/sql.unsafe/)
})

test('YQL locals cannot shadow interpolated parameters', () => {
	let [text] = sql`$p1 = 123; SELECT ${42}`.compile()
	expect(text).toBe('$p1 = 123; SELECT $p0')
	expect(() => sql`$p0 = 123; SELECT ${42}`.compile()).toThrow(/reserved/)
	expect(() => sql`$p1 = 123; SELECT ${1}, ${42}`.compile()).toThrow(/reserved/)
	expect(() => sql`$${sql('p0')} = 1; SELECT ${42}`.compile()).toThrow(/reserved/)
})
