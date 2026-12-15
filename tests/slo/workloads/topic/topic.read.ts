import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { createTopicReader } from '@ydbjs/topic/reader'

import { openTopicMetrics } from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

let { name, params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let consumer = params['consumer'] ?? 'slo-consumer'
let expected = new Map<string, bigint>()
let exitCode = 0

{
	await using metrics = openTopicMetrics(name, 'read')
	using stop = abortOnStop()
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(stop.signal)

	using reader = createTopicReader(driver, { topic, consumer })

	try {
		reading: for await (let batch of reader.read({ signal: stop.signal })) {
			if (!batch.length) continue

			using operation = metrics.start()
			for (let message of batch) {
				let want = expected.get(message.producer) ?? 1n
				if (message.seqNo < want) continue

				if (message.seqNo > want) {
					console.error(
						'[topic.read] gap: producer=%s expected=%s received=%s',
						message.producer,
						want,
						message.seqNo
					)
					exitCode = INTEGRITY_FAILURE
					break reading
				}

				expected.set(message.producer, want + 1n)
				metrics.message()
			}

			await reader.commit(batch)
			operation.outcome = 'success'
		}
	} catch (error) {
		if (!stop.signal.aborted || error !== stop.signal.reason) throw error
	}

	await reader.close()
}

process.exit(exitCode)
