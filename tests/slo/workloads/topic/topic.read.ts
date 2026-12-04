import { workerData } from 'node:worker_threads'

import { ValueType } from '@opentelemetry/api'
import { Driver } from '@ydbjs/core'
import { createTopicReader } from '@ydbjs/topic/reader'

import { installSafetyHandlers } from '../../lib/safety.ts'
import { meterProvider } from '../../lib/telemetry.ts'
import { INTEGRITY_FAILURE, type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let consumer = params['consumer'] ?? 'slo-consumer'

let ctrl = new AbortController()

// RSS is process-wide; the heap gauges describe this worker isolate.
meterProvider
	.getMeter('topic-read-meter')
	.createObservableGauge('sdk_memory_usage', {
		unit: 'bytes',
		valueType: ValueType.INT,
		description: 'Memory usage by the SDK process',
	})
	.addCallback((r) => {
		let usage = process.memoryUsage()
		r.observe(usage.rss, { worker: name, type: 'rss' })
		r.observe(usage.external, { worker: name, type: 'external' })
		r.observe(usage.heapUsed, { worker: name, type: 'heapUsed' })
		r.observe(usage.heapTotal, { worker: name, type: 'heapTotal' })
		r.observe(usage.arrayBuffers, { worker: name, type: 'arrayBuffers' })
	})

// A worker can resume at a committed offset. Its first observation establishes a baseline;
// lower sequence numbers can be redeliveries. A forward jump within this worker is terminal for the whole run.
let expected = new Map<string, bigint>()
let delivered = 0
let duplicates = 0
let exitCode = 0

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()
	using reader = createTopicReader(driver, { topic, consumer })
	using _ = abortOnStop(ctrl)

	try {
		reading: for await (let batch of reader.read({ signal: ctrl.signal })) {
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
		if (!ctrl.signal.aborted || err !== ctrl.signal.reason) throw err
	}
}

console.info('[topic.read] delivered=%d duplicates=%d', delivered, duplicates)
process.exit(exitCode)
