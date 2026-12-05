import { randomInt, randomUUID } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Timestamp, Uint64 } from '@ydbjs/value/primitive'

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
	type WorkerData,
	abortOnStop,
	isAbortedBySignal,
	runPaced,
} from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let rps = parseInt(params['rps'] ?? '100', 10)
let timeout = parseInt(params['timeout'] ?? '100', 10)
let keyspace = parseInt(params['keyspace'] ?? '1000', 10)

let admission = new AbortController()
let meter = meterProvider.getMeter('kv-write-meter')
let metrics = registerOperationMetrics(meter, 'write')
registerMemoryUsage(meter, name)

try {
	using _ = abortOnStop(admission)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(admission.signal)
	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))
	let firstSdkError: unknown

	async function writeOp(): Promise<void> {
		let id = new Uint64(BigInt(randomInt(keyspace)))
		let start = metrics.start()
		let retries = 0

		let outcome: OperationOutcome = 'error'

		try {
			await sql`UPSERT INTO ${table} (hash, id, payload_str, payload_double, payload_timestamp) VALUES (
				Digest::NumericHash(${id}),
				${id},
				${randomUUID()},
				${Math.random()},
				${new Timestamp(new Date())}
			);`
				.idempotent(true)
				.isolation('serializableReadWrite')
				.timeout(timeout)
				.on('retry', () => retries++)

			outcome = 'success'
		} catch (err) {
			if (admission.signal.aborted) reportKvIncomplete(name, err)
			else firstSdkError ??= err
		} finally {
			metrics.finish(start, 1 + retries, outcome)
		}
	}

	console.info('running at %d RPS (keyspace=%d)', rps, keyspace)
	await runPaced(rps, writeOp, admission.signal)
	if (firstSdkError) console.warn('[%s] first SDK operation error:', name, firstSdkError)
} catch (error) {
	if (!isAbortedBySignal(error, admission.signal)) throw error
	if (admission.signal.reason === DURATION_ELAPSED) {
		reportKvIncomplete(name, 'driver was not ready before the measurement window ended')
	}
} finally {
	await shutdownTelemetry(name)
}
