import { workerData } from 'node:worker_threads'

import { ValueType } from '@opentelemetry/api'
import { Driver } from '@ydbjs/core'
import { TopicWriter } from '@ydbjs/topic'

import { installSafetyHandlers } from '../../lib/safety.ts'
import { meterProvider } from '../../lib/telemetry.ts'
import { RateLimiter } from '../../lib/rate-limiter.ts'
import { type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let rps = Number(params['rps'] ?? 100)
let topic = params['topic'] ?? 'slo-topic'
let partitions = Number(params['partitions'] ?? 10)
let size = Number(params['size'] ?? 128)

if (!Number.isSafeInteger(rps) || rps <= 0) throw new RangeError('rps must be a positive integer')
if (!Number.isSafeInteger(partitions) || partitions <= 0)
	throw new RangeError('partitions must be a positive integer')
if (!Number.isSafeInteger(size) || size < 0)
	throw new RangeError('size must be a non-negative integer')

let ctrl = new AbortController()

// RSS is process-wide; the heap gauges describe this worker isolate.
meterProvider
	.getMeter('topic-write-meter')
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

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	using _ = abortOnStop(ctrl)
	let writers: TopicWriter[] = []
	try {
		// Pin each producer to a single partition so its sequence can be checked in read order.
		for (let i = 0; i < partitions; i++) {
			writers.push(
				new TopicWriter(driver, { topic, producer: `w-${i}`, partitionId: BigInt(i) })
			)
		}
		let limiter = new RateLimiter(rps)
		let payload = new Uint8Array(size)
		let next = 0
		console.info(
			'[topic.write] %d producers at %d RPS total (topic=%s)',
			partitions,
			rps,
			topic
		)
		while (!ctrl.signal.aborted) {
			try {
				// oxlint-disable-next-line no-await-in-loop -- One pacing permit admits one write across all producers.
				await limiter.wait(ctrl.signal)
			} catch (error) {
				if (ctrl.signal.aborted) break
				throw error
			}
			writers[next]!.write(payload)
			next = (next + 1) % writers.length
		}
		await Promise.all(writers.map((writer) => writer.close()))
	} finally {
		for (let writer of writers) writer.destroy()
	}
}

process.exit(0)
