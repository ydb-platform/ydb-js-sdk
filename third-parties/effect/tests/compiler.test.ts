import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { expect, inject, test } from 'vitest'

import { layer } from '../src/index.js'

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
		expect(yield* sql`$p1 = 123; SELECT ${42} AS x`).toEqual([{ x: 42 }])
		expect(yield* sql.unsafe('SELECT $__ydbjs_p1 AS x', [42])).toEqual([{ x: 42 }])
	})
	await Effect.runPromise(
		Effect.provide(program, layer({ connectionString: inject('connectionString') })),
		{
			signal,
		}
	)
})
