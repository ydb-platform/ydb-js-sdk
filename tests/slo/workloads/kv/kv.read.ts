import { randomInt } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'

import { kvTableName, reportKvIncomplete } from '../../lib/kv.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	type OperationOutcome,
	meterProvider,
	registerMemoryUsage,
	registerOperationMetrics,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import {
	DURATION_ELAPSED,
	INTEGRITY_FAILURE,
	type WorkerData,
	abortOnStop,
	isAbortedBySignal,
	runPaced,
} from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let rps = parseInt(params['rps'] ?? '1000', 10)
let timeout = parseInt(params['timeout'] ?? '100', 10)
let keyspace = parseInt(params['keyspace'] ?? '1000', 10)

let admission = new AbortController()
let meter = meterProvider.getMeter('kv-read-meter')
let metrics = registerOperationMetrics(meter, 'read')
registerMemoryUsage(meter, name)

try {
	using _ = abortOnStop(admission)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(admission.signal)
	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	let verified = false
	let firstSdkError: unknown

	async function readOp(): Promise<void> {
		let key = BigInt(randomInt(keyspace))
		let id = new Uint64(key)
		let start = metrics.start()
		let retries = 0

		let outcome: OperationOutcome = 'error'

		try {
			let result = await sql<
				[{ id: bigint }]
			>`SELECT * FROM ${table} WHERE id = ${id} AND hash = Digest::NumericHash(${id})`
				.idempotent(true)
				.isolation('onlineReadOnly')
				.timeout(timeout)
				.on('retry', () => retries++)

			let rows = result[0]
			if (result.length !== 1 || rows?.length !== 1 || rows[0]?.id !== key) {
				if (process.exitCode !== INTEGRITY_FAILURE) {
					console.error('[%s] Expected one prefilled KV row for key %s', name, key, {
						sets: result.length,
						rows: rows?.length,
						returnedKey: rows?.[0]?.id,
					})
				}
				process.exitCode = INTEGRITY_FAILURE
				return
			}
			verified = true
			outcome = 'success'
		} catch (err) {
			if (admission.signal.aborted) reportKvIncomplete(name, err)
			else firstSdkError ??= err
		} finally {
			metrics.finish(start, 1 + retries, outcome)
		}
	}

	console.info('running at %d RPS (keyspace=%d)', rps, keyspace)
	await runPaced(rps, readOp, admission.signal)
	if (firstSdkError) console.warn('[%s] first SDK operation error:', name, firstSdkError)
	if (!verified) reportKvIncomplete(name, 'no prefilled row was verified')
} catch (error) {
	if (!isAbortedBySignal(error, admission.signal)) throw error
	if (admission.signal.reason === DURATION_ELAPSED) {
		reportKvIncomplete(name, 'driver was not ready before the measurement window ended')
	}
} finally {
	await shutdownTelemetry(name)
}
