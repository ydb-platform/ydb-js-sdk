import { randomUUID } from 'node:crypto'

import { inject } from 'vitest'

import { Driver } from '@ydbjs/core'
import { type SQLClient, query } from '@ydbjs/query'

export type Database = { sql: SQLClient; driver: Driver; table: string }

export async function db(
	{ signal }: { signal: AbortSignal },
	use: (database: Database) => Promise<void>
) {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await driver.ready(signal)

	await using sql = query(driver, { poolOptions: { maxSize: 1 } })
	let table = 'search_' + randomUUID().replaceAll('-', '')

	try {
		await use({ sql, driver, table })
	} finally {
		await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(AbortSignal.timeout(10_000))
	}
}
