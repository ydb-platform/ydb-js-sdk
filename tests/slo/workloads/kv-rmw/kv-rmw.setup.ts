import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'

import { rmwTables } from '../../lib/kv-rmw.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()
process.exitCode = 1

let { params } = workerData as WorkerData
let counterCount = Number(params['counters'] ?? 2)
let { counters, ledger } = rmwTables(process.env['SLO_KV_NAMESPACE'])

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	await using sql = query(driver)

	let initialCounters = Array.from(
		{ length: counterCount },
		(_, counterId) =>
			new Struct({ counter_id: new Uint64(BigInt(counterId)), value: new Uint64(0n) })
	)

	await sql`
		CREATE TABLE ${counters} (
			counter_id Uint64 NOT NULL,
			value Uint64 NOT NULL,
			PRIMARY KEY (counter_id)
		);
	`

	await sql`
		INSERT INTO ${counters}
		SELECT counter_id, value FROM AS_TABLE(${initialCounters});
	`.isolation('serializableReadWrite')

	await sql`
		CREATE TABLE ${ledger} (
			op_id Text NOT NULL,
			counter_id Uint64 NOT NULL,
			PRIMARY KEY (op_id)
		);
	`

	console.log(`[kv-rmw.setup] created ${counters} and ${ledger} (${counterCount} counters)`)
}

process.exit(0)
