import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'

import { kvTableName } from '../../lib/kv.ts'
import { openKvMetrics } from '../../lib/telemetry.ts'
import { type WorkerData, abortOnStop, runPaced } from '../../lib/worker-api.ts'

let { name, params } = workerData as WorkerData
let rps = parseInt(params['rps'] ?? '1000', 10)
let timeout = parseInt(params['timeout'] ?? '100', 10)
let keyspace = parseInt(params['keyspace'] ?? '1000', 10)

{
	await using metrics = openKvMetrics(name, 'read')
	using stop = abortOnStop()

	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(stop.signal)

	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	let verified = false

	async function readOp(): Promise<void> {
		let key = BigInt(randomInt(keyspace))
		let id = new Uint64(key)
		using operation = metrics.start()

		let result

		try {
			result = await sql<[{ id: bigint }]>`
				SELECT * FROM ${table}
				WHERE id = ${id} AND hash = Digest::NumericHash(${id})
			`
				.idempotent(true)
				.isolation('onlineReadOnly')
				.timeout(timeout)
				.on('retry', () => operation.attempts++)
		} catch (err) {
			if (stop.signal.aborted) {
				throw new Error(`verification incomplete: ${err}`, { cause: err })
			}

			return
		}

		let [rows] = result
		assert.equal(rows.length, 1, 'Expected one prefilled KV row')
		assert.equal(rows[0]!.id, key)

		verified = true
		operation.outcome = 'success'
	}

	console.info('running at %d RPS (keyspace=%d)', rps, keyspace)
	await runPaced(rps, readOp, stop.signal)

	assert(verified, 'KV reader finished without a verified row')
}

process.exit(process.exitCode ?? 0)
