import { expect, inject, test } from 'vitest'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { QueryClient, query } from '@ydbjs/query'
import { inQueryScope, transactionOf } from '@ydbjs/query/interop'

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

test('integrations can distinguish a leased client from another pool on the same driver', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using owner = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	await using other = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	let sql = query(other)

	await owner.retryTransaction({ signal }, async (tx) => {
		await tx.execute('SELECT 1')
		expect(tx.isolation).toBe('serializableReadWrite')
		expect(inQueryScope(owner)).toBe(true)
		expect(inQueryScope(other)).toBe(false)

		await sql.begin({ signal, isolation: 'snapshotReadOnly' }, async (read) => {
			await read`SELECT 2`
			expect(read.isolation).toBe('snapshotReadOnly')
			expect(transactionOf(read).isolation).toBe(read.isolation)
			expect(inQueryScope(owner)).toBe(true)
			expect(inQueryScope(other)).toBe(true)
		})

		expect(inQueryScope(other)).toBe(false)
		tx.onClose((committed) => {
			expect(committed).toBe(true)
			expect(inQueryScope(owner)).toBe(true)
		})
	})

	expect(inQueryScope(owner)).toBe(false)
})
