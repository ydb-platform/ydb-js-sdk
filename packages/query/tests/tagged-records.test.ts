import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

function createDriver() {
	return new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
}

test.for([
	{ shape: 'a string', record: { type: 'book', title: 'sample' } },
	{
		shape: 'a nested record with a kind field',
		record: { type: { kind: 'book' }, title: 'sample' },
	},
])('binds a record whose type field is $shape', async ({ record }, { signal }) => {
	using driver = createDriver()
	await using sql = query(driver)
	expect(await sql`SELECT ${record} AS item`.signal(signal)).toEqual([[{ item: record }]])
})

test('preserves a backslash in a result column name', async ({ signal }) => {
	using driver = createDriver()
	await using sql = query(driver)
	let column = String.raw`ledger\notes`
	expect(await sql`SELECT 42 AS ${sql.identifier(column)}`.signal(signal)).toEqual([
		[{ [column]: 42 }],
	])
})
