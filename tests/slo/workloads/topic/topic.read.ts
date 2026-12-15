import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { createTopicReader } from '@ydbjs/topic/reader'

import { installSafetyHandlers } from '../../lib/safety.ts'
import { meterProvider, registerMemoryUsage } from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let consumer = params['consumer'] ?? 'slo-consumer'

registerMemoryUsage(meterProvider.getMeter('topic-read-meter'), name)

// A worker can resume at a committed offset. Its first observation establishes a baseline;
// lower sequence numbers can be redeliveries. A forward jump within this worker is terminal for the whole run.
let expected = new Map<string, bigint>()
let exitCode = 0
let delivered = 0
let duplicates = 0

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	using reader = createTopicReader(driver, { topic, consumer })
	using stop = abortOnStop()

	try {
		reading: for await (let batch of reader.read({ signal: stop.signal })) {
			for (let message of batch) {
				let want = expected.get(message.producer)

				if (want === undefined || message.seqNo === want) {
					expected.set(message.producer, message.seqNo + 1n)
					delivered += 1
				} else if (message.seqNo > want) {
					console.error(
						'[topic.read] forward seqno gap: producer=%s expected=%s received=%s',
						message.producer,
						want,
						message.seqNo
					)

					exitCode = INTEGRITY_FAILURE
					break reading
				} else {
					duplicates += 1
				}
			}

			await reader.commit(batch)
		}
	} catch (err) {
		// The intentional stop aborts read(); anything else is an SDK failure.
		if (!stop.signal.aborted || err !== stop.signal.reason) {
			throw err
		}
	}
}

console.info('[topic.read] delivered=%d duplicates=%d', delivered, duplicates)
process.exit(exitCode)
