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
	expect(text).toBe('SELECT $ydbjs_p0 FROM `a\\\\b``c` WHERE id = $ydbjs_p1 AND name = $ydbjs_p2')
	let values = bind(Object.freeze([...params]))
	expect(values).toEqual({ $ydbjs_p0: 1, $ydbjs_p1: id, $ydbjs_p2: name })
	expect(values['$ydbjs_p1']).toBe(id)
})

test('parameterized raw fragments cannot silently reuse generated parameter names', () => {
	let raw = sql.unsafe('SELECT $ydbjs_p0', [42])
	expect(raw.compile()).toEqual(['SELECT $ydbjs_p0', [42]])
	expect(() => sql`${raw}, ${1}`.compile()).toThrow(/sql.unsafe/)
	expect(() => sql`${raw} UNION ALL ${raw}`.compile()).toThrow(/sql.unsafe/)
})

test('YQL with local variables reaches Query with its original parameterized text', () => {
	let [text, params] = sql`$value = ${null}; SELECT $value, ${[]}, ${new Map()}`.compile()
	expect(text).toBe('$value = $ydbjs_p0; SELECT $value, $ydbjs_p1, $ydbjs_p2')
	expect(params).toEqual([null, [], new Map()])
})
