import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

test('binds a struct with a quoted member name through the SQL tag', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using sql = query(driver)
	let record = { 'order total': 42, nested: { 'line-item': 'book' } }
	expect(await sql`SELECT ${record} AS item`.signal(signal)).toEqual([[{ item: record }]])
})
