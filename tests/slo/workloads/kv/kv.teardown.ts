import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

import { kvTableName } from '../../lib/kv.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'

installSafetyHandlers()

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	console.log('[kv.teardown] dropping test table')
	await sql`DROP TABLE IF EXISTS ${table};`
	console.log('[kv.teardown] done')
}

process.exit(0)
