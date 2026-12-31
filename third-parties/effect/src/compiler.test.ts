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
	expect(text).toBe(
		'SELECT $__ydbjs_p1 FROM `a\\\\b``c` WHERE id = $__ydbjs_p2 AND name = $__ydbjs_p3'
	)
	let values = bind(Object.freeze(params))
	expect(values).toEqual({ $__ydbjs_p1: 1, $__ydbjs_p2: id, $__ydbjs_p3: name })
	expect(values['$__ydbjs_p2']).toBe(id)
})

test('parameterized raw fragments cannot silently reuse generated parameter names', () => {
	let raw = sql.unsafe('SELECT $__ydbjs_p1', [42])
	expect(raw.compile()).toEqual(['SELECT $__ydbjs_p1', [42]])
	expect(() => sql`${raw}, ${1}`.compile()).toThrow(/sql.unsafe/)
	expect(() => sql`${raw} UNION ALL ${raw}`.compile()).toThrow(/sql.unsafe/)
})

test('YQL locals cannot shadow interpolated parameters', () => {
	let [text] = sql`$p1 = 123; SELECT ${42}`.compile()
	expect(text).toBe('$p1 = 123; SELECT $__ydbjs_p1')
	expect(() => sql`$__ydbjs_p1 = 123; SELECT ${42}`.compile()).toThrow(/reserved/)
	expect(() => sql`$${sql('__ydbjs_p1')} = 1; SELECT ${42}`.compile()).toThrow(/reserved/)
})
