import { workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { type TopicWriter, createTopicWriter } from '@ydbjs/topic/writer'

import { installSafetyHandlers } from '../../lib/safety.ts'
import { meterProvider, registerMemoryUsage } from '../../lib/telemetry.ts'
import { RateLimiter } from '../../lib/rate-limiter.ts'
import { type WorkerData, abortOnStop } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { name, params } = workerData as WorkerData
let rps = Number(params['rps'] ?? 100)
let size = Number(params['size'] ?? 128)
let topic = params['topic'] ?? 'slo-topic'
let partitions = Number(params['partitions'] ?? 10)

registerMemoryUsage(meterProvider.getMeter('topic-write-meter'), name)

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready()

	using stop = abortOnStop()
	using stack = new DisposableStack()
	let writers = new Array<TopicWriter>(partitions)

	// Pin each producer to a single partition so its sequence can be checked in read order.
	for (let i = 0; i < partitions; i++) {
		let writer = createTopicWriter(driver, {
			topic,
			producer: `w-${i}`,
			partitionId: BigInt(i),
		})

		writers[i] = stack.use(writer)
	}

	let limiter = new RateLimiter(rps)
	let payload = new Uint8Array(size)

	console.info('[topic.write] %d producers at %d RPS total (topic=%s)', partitions, rps, topic)

	let next = 0

	while (!stop.signal.aborted) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- One pacing permit admits one write across all producers.
			await limiter.wait(stop.signal)
		} catch (error) {
			if (stop.signal.aborted) {
				break
			}

			throw error
		}

		writers[next]!.write(payload)
		next = (next + 1) % writers.length
	}

	await Promise.all(writers.map((writer) => writer.close()))
}

process.exit(0)
