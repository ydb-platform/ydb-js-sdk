import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

import { type ControlRow, controlTable } from '../tests/slo/lib/kv-control.ts'

test('a late control write cannot roll back an acknowledged KV generation', async (tc) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(tc.signal)
	await using sql = query(driver)
	let table = sql.identifier('slo_control_' + randomUUID().replaceAll('-', ''))
	await sql`CREATE TABLE ${table} (
		hash Uint64, id Uint64, payload_str Text, payload_double Double,
		payload_timestamp Timestamp, payload_hash Uint64, PRIMARY KEY (hash, id)
	)`.signal(tc.signal)
	try {
		let control = controlTable(sql, table)
		let old: ControlRow = {
			hash: 0n,
			id: 18446744073709551615n,
			payload_str: 'slo:1',
			payload_double: 0.5,
			payload_timestamp: 1_700_000_000_000_000n,
			payload_hash: 1n,
		}
		let next: ControlRow = { ...old, payload_str: 'slo:2', payload_hash: 2n }
		await control.write(next).signal(tc.signal)
		await control.write(old).signal(tc.signal)
		expect(await control.read().values().signal(tc.signal)).toEqual([[Object.values(next)]])
		await control.write(next).signal(tc.signal)
		expect(await control.read().values().signal(tc.signal)).toEqual([[Object.values(next)]])
	} finally {
		await sql`DROP TABLE IF EXISTS ${table}`.signal(AbortSignal.timeout(5000))
	}
})
