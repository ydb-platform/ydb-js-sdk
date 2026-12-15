import { randomUUID } from 'node:crypto'

import { expect, inject, test, vi } from 'vitest'

import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'

import { query } from '../src/index.js'

test('orders strict commits from begin, isolation and PRAGMA', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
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
})

test('a metadata listener failure preserves the inline commit timestamp without replaying the write', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using sql = query(driver)
	let table = sql.identifier(`strict_rw_${randomUUID().replaceAll('-', '')}`)
	await sql`CREATE TABLE ${table} (id Uint64, PRIMARY KEY (id))`.signal(signal)
	try {
		let write = sql`INSERT INTO ${table} (id) VALUES (1)`
			.isolation('strictSerializableReadWrite')
			.signal(signal)
		let cause = new YDBError(Status.ABORTED, [])
		let retry = vi.fn()
		write.on('retry', retry)
		write.once('metadata', () => {
			throw cause
		})

		await expect(Promise.resolve(write)).rejects.toMatchObject({ cause })
		expect(retry).not.toHaveBeenCalled()
		expect(write.commitTimestamp()?.planStep).toBeGreaterThan(0n)

		using observer = new Driver(inject('connectionString'), {
			'ydb.sdk.enable_discovery': false,
		})
		await using read = query(observer)
		expect(await read`SELECT id FROM ${table}`.signal(signal)).toEqual([[{ id: 1n }]])
	} finally {
		await sql`DROP TABLE ${table}`.signal(AbortSignal.timeout(5000))
	}
})
