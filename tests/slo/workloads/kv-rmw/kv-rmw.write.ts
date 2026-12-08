import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

import { type RmwAdapter, RmwIntegrityError, queryRmwAdapter, rmwTables } from '../../lib/kv-rmw.ts'
import { rmwParameters, runRmw } from '../../lib/kv-rmw-run.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import { openKvMetrics } from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()
process.exitCode = 1
let { name, params } = workerData as WorkerData
let { rps, concurrency, counters, timeout } = rmwParameters(params)
let tables = rmwTables(process.env['SLO_KV_NAMESPACE'])
let admission = new AbortController()
let exitCode = 0
function fail(error: unknown) {
	if (exitCode !== 0) return
	let corrupt = error instanceof RmwIntegrityError
	exitCode = corrupt ? INTEGRITY_FAILURE : 1
	console.error(
		corrupt ? '[kv-rmw.write] data mismatch:' : '[kv-rmw.write] verification incomplete:',
		error
	)
}
try {
	await using metrics = openKvMetrics(name, 'write')
	using _ = abortOnStop(admission)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(admission.signal)
	await using sql = query(driver)
	let native = queryRmwAdapter(sql, tables, timeout)
	let sdkAttempts = 0
	let adapter: RmwAdapter = {
		read: native.read,
		async apply(operation) {
			using measurement = metrics.start(0)
			await native.apply(operation, () => {
				measurement.attempts++
				sdkAttempts++
			})
			measurement.outcome = 'success'
		},
	}
	console.log(
		'[kv-rmw.write] running rps=%d concurrency=%d counters=%d timeout=%dms',
		rps,
		concurrency,
		counters,
		timeout
	)
	let result = await runRmw({
		adapter,
		generation: tables.generation,
		counterCount: counters,
		rps,
		concurrency,
		signal: admission.signal,
		onFailure: fail,
		onDiagnosticsError: (error) =>
			console.error('[kv-rmw.write] invariant diagnostics failed:', error),
	})
	console.log(
		'[kv-rmw.write] verified %d exact logical IDs, %d counters; SDK attempts=%d, confirmed=%d, unconfirmed=%d',
		result.snapshot.ledger.length,
		result.snapshot.counters.length,
		sdkAttempts,
		result.confirmed,
		result.unconfirmed
	)
} catch (error) {
	fail(error)
}
process.exit(exitCode)
