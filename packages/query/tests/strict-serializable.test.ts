import { randomUUID } from 'node:crypto'

import { expect, test } from 'vitest'

import { Driver } from '@ydbjs/core'

import { query } from '../src/index.js'

let connectionString = process.env['YDB_STRICT_RW_CONNECTION_STRING'] ?? ''

test.skipIf(!connectionString)(
	'returns ordered commit timestamps for explicit and inline commits on YDB',
	async ({ signal }) => {
		using driver = new Driver(connectionString, { 'ydb.sdk.enable_discovery': false })
		await driver.ready(signal)
		await using sql = query(driver)
		let table = sql.identifier(`strict_rw_${randomUUID().replaceAll('-', '')}`)

		await sql`CREATE TABLE ${table} (id Uint64, value Utf8, PRIMARY KEY (id))`.signal(signal)
		try {
			let op = sql.begin({ isolation: 'strictSerializableReadWrite', signal }, async (tx) => {
				await tx`UPSERT INTO ${table} (id, value) VALUES (1, 'explicit')`
				return 42
			})

			expect(op.commitTimestamp()).toBeUndefined()
			expect(await op).toBe(42)
			let explicit = op.commitTimestamp()!
			expect(explicit?.planStep).toBeGreaterThan(0n)
			expect(explicit?.txId).toBeGreaterThan(0n)

			let write = sql`
				UPSERT INTO ${table} (id, value) VALUES (2, 'inline');
				SELECT 42 AS marker;
			`
				.isolation('strictSerializableReadWrite')
				.signal(signal)
			expect(write.commitTimestamp()).toBeUndefined()
			expect(await write).toEqual([[{ marker: 42 }]])

			let inline = write.commitTimestamp()!
			expect(inline?.planStep).toBeGreaterThan(0n)
			expect(inline?.txId).toBeGreaterThan(0n)
			expect(explicit.compare(inline)).toBeLessThan(0)

			let implicit = sql`
				PRAGMA ydb.DefaultTxMode="StrictSerializableRW";
				UPSERT INTO ${table} (id, value) VALUES (3, 'implicit');
			`.signal(signal)
			await implicit
			let timestamp = implicit.commitTimestamp()
			expect(timestamp).toBeDefined()
			expect(inline.compare(timestamp!)).toBeLessThan(0)

			let read = sql`SELECT value FROM ${table} ORDER BY id`
				.isolation('strictSerializableReadWrite')
				.signal(signal)
			expect(await read).toEqual([
				[{ value: 'explicit' }, { value: 'inline' }, { value: 'implicit' }],
			])
			expect(read.commitTimestamp()).toBeUndefined()
		} finally {
			await sql`DROP TABLE ${table}`.signal(AbortSignal.timeout(5000))
		}
	}
)
