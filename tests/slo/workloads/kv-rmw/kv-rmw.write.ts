import { randomUUID } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'

import {
	type CounterRow,
	type Increment,
	type LedgerEntry,
	rmwTables,
	verifyRmw,
} from '../../lib/kv-rmw.ts'
import { meterProvider, openKvMetrics } from '../../lib/telemetry.ts'
import { type WorkerData, abortOnStop, runPaced } from '../../lib/worker-api.ts'

let { name, params } = workerData as WorkerData
let rps = Number(params['rps'] ?? 100)
let concurrency = Number(params['concurrency'] ?? 4)
let counterCount = Number(params['counters'] ?? 2)
let timeoutMs = Number(params['timeout'] ?? 5000)

{
	await using metrics = openKvMetrics(name, 'write')
	using stop = abortOnStop()

	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(stop.signal)

	await using sql = query(driver)
	let tables = rmwTables(process.env['SLO_KV_NAMESPACE'])
	let increments = new Map<string, Increment>()

	async function incrementCounter(): Promise<void> {
		let operationId = randomUUID()
		let counterId = BigInt(increments.size % counterCount)
		let increment: Increment = { counterId, acknowledged: false }
		increments.set(operationId, increment)

		using measurement = metrics.start()
		let options = {
			isolation: 'serializableReadWrite' as const,
			idempotent: true,
			signal: AbortSignal.timeout(timeoutMs),
			onRetry: () => measurement.attempts++,
		}

		let counterKey = new Uint64(counterId)
		try {
			await sql.begin(options, async (tx) => {
				let [[entry]] = await tx<[{ op_id: string }]>`
					SELECT op_id FROM ${tables.ledger} WHERE op_id = ${operationId};
				`
				if (entry) return

				let [[counter]] = await tx<[{ value: bigint }]>`
					SELECT value FROM ${tables.counters} WHERE counter_id = ${counterKey};
				`
				await tx`
					UPDATE ${tables.counters}
					SET value = ${new Uint64(counter!.value + 1n)}
					WHERE counter_id = ${counterKey};

					INSERT INTO ${tables.ledger} (op_id, counter_id)
					VALUES (${operationId}, ${counterKey});
				`
			})
		} catch {
			return
		}

		increment.acknowledged = true
		measurement.outcome = 'success'
	}

	// Replacing winners immediately can starve contenders waiting in retry backoff.
	async function runRound(): Promise<void> {
		await Promise.all(Array.from({ length: concurrency }, incrementCounter))
	}

	async function readSnapshot() {
		try {
			return await sql<[CounterRow, LedgerEntry]>`
				SELECT counter_id, value FROM ${tables.counters};
				SELECT op_id, counter_id FROM ${tables.ledger};
			`
				.idempotent(true)
				.isolation('snapshotReadOnly')
				.timeout(timeoutMs)
		} catch (error) {
			let message = `KV RMW verification incomplete: could not read final snapshot: ${error}`
			throw new Error(message, { cause: error })
		}
	}

	let roundsPerSecond = rps / concurrency
	await runPaced(roundsPerSecond, runRound, stop.signal, 1)

	let [counters, ledger] = await readSnapshot()
	let summary = verifyRmw(increments, counterCount, counters, ledger)

	meterProvider
		.getMeter(name)
		.createGauge('sdk_rmw_commits_without_ack')
		.record(summary.committedWithoutAck)

	console.info(
		'[kv-rmw.write] SDK acknowledged %d of %d operations',
		summary.acknowledged,
		increments.size
	)
	console.info(
		'[kv-rmw.write] Verified %d committed increments across %d counters in YDB',
		ledger.length,
		counterCount
	)

	let sdkErrors = summary.committedWithoutAck + summary.absentFromSnapshot
	if (sdkErrors > 0) {
		console.info(
			'[kv-rmw.write] Operations with SDK errors (%d total) — %d committed, %d absent from the snapshot',
			sdkErrors,
			summary.committedWithoutAck,
			summary.absentFromSnapshot
		)
	}
}

process.exit(process.exitCode ?? 0)
