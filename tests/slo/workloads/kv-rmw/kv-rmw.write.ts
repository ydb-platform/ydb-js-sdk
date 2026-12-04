import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

import { type RmwAdapter, RmwIntegrityError, queryRmwAdapter, rmwTables } from '../../lib/kv-rmw.ts'
import { rmwParameters, runRmw } from '../../lib/kv-rmw-run.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	meterProvider,
	registerMemoryUsage,
	registerOperationMetrics,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()
process.exitCode = 1
let { name, params } = workerData as WorkerData
let { rps, concurrency, counters, timeout } = rmwParameters(params)
let tables = rmwTables(process.env['SLO_KV_NAMESPACE'])
let admission = new AbortController()
using _ = abortOnStop(admission)
let driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
let meter = meterProvider.getMeter('kv-rmw-write-meter')
let metrics = registerOperationMetrics(meter, 'write')
registerMemoryUsage(meter, name)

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
	await driver.ready(admission.signal)
	await using sql = query(driver)
	let native = queryRmwAdapter(sql, tables, timeout)
	let sdkAttempts = 0
	let adapter: RmwAdapter = {
		read: native.read,
		async apply(operation) {
			let start = metrics.start()
			let count = 0
			let status: 'success' | 'error' = 'error'
			try {
				await native.apply(operation, () => {
					count++
					sdkAttempts++
				})
				status = 'success'
			} finally {
				metrics.finish(start, count, status)
			}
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
} finally {
	await shutdownTelemetry(name)
	driver.close()
}
process.exit(exitCode)
