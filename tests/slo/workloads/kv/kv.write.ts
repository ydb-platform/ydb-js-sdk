import { randomInt, randomUUID } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Timestamp, Uint64 } from '@ydbjs/value/primitive'

import { kvTableName } from '../../lib/kv.ts'
import { openKvMetrics } from '../../lib/telemetry.ts'
import { type WorkerData, abortOnStop, runPaced } from '../../lib/worker-api.ts'

let { name, params } = workerData as WorkerData
let rps = parseInt(params['rps'] ?? '100', 10)
let timeout = parseInt(params['timeout'] ?? '100', 10)
let keyspace = parseInt(params['keyspace'] ?? '1000', 10)

{
	await using metrics = openKvMetrics(name, 'write')
	using stop = abortOnStop()

	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(stop.signal)

	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	async function writeOp(): Promise<void> {
		let id = new Uint64(BigInt(randomInt(keyspace)))
		using operation = metrics.start()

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
				.on('retry', () => operation.attempts++)
		} catch (err) {
			if (stop.signal.aborted) {
				throw new Error(`verification incomplete: ${err}`, { cause: err })
			}

			return
		}

		operation.outcome = 'success'
	}

	console.info('running at %d RPS (keyspace=%d)', rps, keyspace)
	await runPaced(rps, writeOp, stop.signal)
}

process.exit(process.exitCode ?? 0)
