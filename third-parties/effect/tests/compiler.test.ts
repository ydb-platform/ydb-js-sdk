import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { expect, inject, test } from 'vitest'

import { layer } from '../src/index.js'

test('sql.unsafe binds null and empty collections alongside explicit YQL declarations', async ({
	signal,
}) => {
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let args = [null, [], new Map(), new Set()]
		let expected = [{ missing: null, items: [], dict: new Map(), tuple: [] }]
		let text = 'SELECT $p0 AS missing, $p1 AS items, $p2 AS dict, $p3 AS tuple'
		expect(yield* sql.unsafe(text, args)).toEqual(expected)
		let mixed = sql.unsafe('DECLARE $p1 AS Int32; SELECT $p0 AS missing, $p1 AS id', [null, 42])
		expect(yield* mixed).toEqual([{ missing: null, id: 42 }])
	})
	await Effect.runPromise(
		Effect.provide(program, layer({ connectionString: inject('connectionString') })),
		{ signal }
	)
})

test('YQL values tables support null parameters and empty membership lists', async ({ signal }) => {
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let records = [
			{ id: 1, name: null },
			{ id: 2, name: 'two' },
		] as const
		let source = sql.updateValues(records, 'updates')
		let all = yield* sql`SELECT * FROM ${source} WHERE id NOT IN ${sql.in([])} ORDER BY id`
		let none = yield* sql`SELECT * FROM ${source} WHERE id IN ${sql.in([])}`
		expect(all).toEqual(records)
		expect(none).toEqual([])
		expect(yield* sql`SELECT ${[]} AS items`).toEqual([{ items: [] }])
		expect(yield* sql`$p0 = 123; SELECT ${42} AS x, $p0 AS local_value`).toEqual([
			{ x: 42, local_value: 123 },
		])
		expect(yield* sql.unsafe('SELECT $p0 AS x', [42])).toEqual([{ x: 42 }])
	})
	await Effect.runPromise(
		Effect.provide(program, layer({ connectionString: inject('connectionString') })),
		{
			signal,
		}
	)
})
