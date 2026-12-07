import { randomUUID } from 'node:crypto'
import { workerData } from 'node:worker_threads'

import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'
import { type RetryConfig, retry, strategies } from '@ydbjs/retry'
import { Double, Timestamp, Uint64 } from '@ydbjs/value/primitive'

import { kvTableName } from '../../lib/kv.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params } = workerData as WorkerData
let prefill = parseInt(params['prefill'] ?? '1000', 10)
let batchSize = 1000

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	await using sql = query(driver)
	let table = sql.identifier(kvTableName(process.env['SLO_KV_NAMESPACE']))

	let [[[version]]] = (await sql`SELECT CAST(version() as Text);`.values()) as [[[string]]]
	console.log('[kv.setup] YDB server version:', version)

	await sql`DROP TABLE IF EXISTS ${table};`

	await sql`
		CREATE TABLE IF NOT EXISTS ${table} (
			hash				Uint64,
			id					Uint64,
			payload_str			Text,
			payload_double		Double,
			payload_timestamp	Timestamp,
			payload_hash		Uint64,

			PRIMARY KEY			(hash, id)
		)
		WITH (
			STORE = ROW,
			UNIFORM_PARTITIONS = 6,
			AUTO_PARTITIONING_BY_SIZE = ENABLED,
			AUTO_PARTITIONING_MIN_PARTITIONS_COUNT = 6,
			AUTO_PARTITIONING_MAX_PARTITIONS_COUNT = 1000
		);`

	console.log('[kv.setup] prefilling %d rows', prefill)

	// Schema propagation can lag behind CREATE TABLE (ydb-platform/ydb#23386, #36335).
	let schemaRetry: RetryConfig = {
		budget: 11,
		strategy: strategies.linear(50),
		retry: (error) => {
			return error instanceof YDBError && error.code === StatusIds_StatusCode.SCHEME_ERROR
		},
	}

	for (let start = 0; start < prefill; start += batchSize) {
		let rows = Array.from({ length: Math.min(batchSize, prefill - start) }, (_, i) => ({
			id: new Uint64(BigInt(start + i)),
			payload_str: randomUUID(),
			payload_double: new Double(Math.random()),
			payload_timestamp: new Timestamp(new Date()),
		}))

		// oxlint-disable-next-line no-await-in-loop
		await retry(schemaRetry, async (signal) => {
			await sql`
				UPSERT INTO ${table}
				SELECT Digest::NumericHash(id) AS hash, id, payload_str, payload_double, payload_timestamp
				FROM AS_TABLE(${rows})
			`
				.idempotent(true)
				.isolation('serializableReadWrite')
				.signal(signal)
		})
	}

	console.log('[kv.setup] prefill done')
}

process.exit(0)
