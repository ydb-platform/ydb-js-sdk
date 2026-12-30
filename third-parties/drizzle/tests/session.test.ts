import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { drizzle } from '../src/index.ts'

test('executes bound values and quoted identifiers through the owned client', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let name = 'field`with\\quotes'
	let value = "O'Reilly\\test"
	let rows = await db.execute(
		sql`select ${value} as ${sql.identifier(name)}, ${null} as missing, ${42} as n`,
		{ signal }
	)
	expect(rows).toEqual([{ [name]: value, missing: null, n: 42 }])
	await expect(db.execute(sql`select 1; select 2`, { signal })).rejects.toThrow(/one result set/)
	await db.close()
	expect(db.$client.closed).toBe(true)
})

test('closing a borrowed client keeps the original pool usable', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using client = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	let tag = query(client)
	await using db = drizzle({ sql: tag })
	expect(db.$client).toBe(client)
	await client.retrySession({ signal }, async () => {
		await expect(db.execute(sql`select 1`, { signal })).rejects.toThrow(/same QueryClient/)
	})
	await db.close()
	await client.retrySession({ signal }, async (executor) => {
		let { resultSets } = await executor.execute('select 1 as n')
		expect(resultSets[0]?.rows).toEqual([{ n: 1 }])
	})
})

test('cancellation preserves the caller reason and subsequent queries succeed', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let reason = new Error('cancelled by application')
	await expect(db.execute(sql`select 1`, { signal: AbortSignal.abort(reason) })).rejects.toBe(
		reason
	)
	await expect(db.execute(sql`select 1 as n`, { signal })).resolves.toEqual([{ n: 1 }])
})

test('a borrowed Driver outlives the pool created by drizzle', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	let db = drizzle({ driver })
	await db.close()
	expect(db.$client.closed).toBe(true)
	await using next = drizzle({ driver })
	await expect(next.execute(sql`select 1 as n`, { signal })).resolves.toEqual([{ n: 1 }])
})
