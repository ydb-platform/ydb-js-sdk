import { randomInt } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'

import { kvTableName, reportKvIncomplete, waitForKvDriver } from '../../lib/kv.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import { openKvMetrics } from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop, runPaced } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let rps = parseInt(params['rps'] ?? '1000', 10)
let timeout = parseInt(params['timeout'] ?? '100', 10)
let keyspace = parseInt(params['keyspace'] ?? '1000', 10)

async function run(): Promise<void> {
	let admission = new AbortController()
	await using metrics = openKvMetrics(name, 'read')
	using _ = abortOnStop(admission)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	if (!(await waitForKvDriver(driver, admission.signal, name))) return

	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	let verified = false
	let firstSdkError: unknown

	async function readOp(): Promise<void> {
		let key = BigInt(randomInt(keyspace))
		let id = new Uint64(key)
		using operation = metrics.start()

		let result
		try {
			result = await sql<
				[{ id: bigint }]
			>`SELECT * FROM ${table} WHERE id = ${id} AND hash = Digest::NumericHash(${id})`
				.idempotent(true)
				.isolation('onlineReadOnly')
				.timeout(timeout)
				.on('retry', () => operation.attempts++)
		} catch (err) {
			if (admission.signal.aborted) reportKvIncomplete(name, err)
			else firstSdkError ??= err
			return
		}

		let rows = result[0]
		let matches = result.length === 1 && rows?.length === 1 && rows[0]?.id === key
		if (!matches) {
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
		operation.outcome = 'success'
	}

	console.info('running at %d RPS (keyspace=%d)', rps, keyspace)
	await runPaced(rps, readOp, admission.signal)
	if (firstSdkError) console.warn('[%s] first SDK operation error:', name, firstSdkError)
	if (!verified) reportKvIncomplete(name, 'no prefilled row was verified')
}

await run()
process.exit(process.exitCode ?? 0)
