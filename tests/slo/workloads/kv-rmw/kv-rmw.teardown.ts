import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

import { rmwTables } from '../../lib/kv-rmw.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'

installSafetyHandlers()
process.exitCode = 1

let { counters, ledger } = rmwTables(process.env['SLO_KV_NAMESPACE'])

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	await using sql = query(driver)

	await sql`DROP TABLE IF EXISTS ${ledger};`
	await sql`DROP TABLE IF EXISTS ${counters};`

	console.log(`[kv-rmw.teardown] removed ${counters} and ${ledger}`)
}

process.exit(0)
