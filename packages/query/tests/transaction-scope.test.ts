import { expect, inject, test } from 'vitest'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'

test('overlapping tagged transactions isolate hooks and never replay a confirmed commit', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using sql = query(driver, { poolOptions: { maxSize: 2 } })
	let cause = new YDBError(StatusIds_StatusCode.ABORTED, [])
	let hooks: string[] = []
	let calls = 0

	await expect(
		sql.transaction({ signal }, async (outer) => {
			calls++
			let id = outer.transactionId
			await sql.transaction({ signal }, async (inner) => {
				expect(outer.transactionId).toBe(id)
				expect(inner.transactionId).not.toBe(id)
				inner.onClose(() => {
					hooks.push('inner')
				})
				outer.onClose(() => {
					hooks.push('outer')
					throw cause
				})
				await inner`SELECT 1`
			})
			expect(hooks).toEqual(['inner'])
			await outer`SELECT 2`
		})
	).rejects.toMatchObject({ committed: true, cause })
	expect(calls).toBe(1)
	expect(hooks).toEqual(['inner', 'outer'])
})
