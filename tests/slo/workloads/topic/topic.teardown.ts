import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'

{
	let signal = AbortSignal.timeout(30_000)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(signal)

	await using sql = query(driver)

	console.log('[topic.teardown] dropping topic %s', topic)
	await sql`DROP TOPIC IF EXISTS ${sql.identifier(topic)}`.signal(signal)
	console.log('[topic.teardown] done')
}

process.exit(0)
