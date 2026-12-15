import assert from 'node:assert/strict'
import { once } from 'node:events'
import { parentPort, workerData } from 'node:worker_threads'

import { TopicWriter } from '@ydbjs/topic'
import { GZIP_CODEC, RAW_CODEC, ZSTD_CODEC } from '@ydbjs/topic/codec'

import { shutdownTelemetry } from '../../lib/telemetry.ts'
import { abortOnStop } from '../../lib/worker-api.ts'
import { createTopicAuth } from './lib/auth.ts'
import { monitor } from './lib/monitor.ts'
import { drainMs, partitions, payload, producer, windowSize, writers } from './lib/partition.ts'

let { name, topic, index } = workerData as { name: string; topic: string; index: number }
let port = parentPort!
let committed = 0
port.on('message', (message) => {
	if (message.type === 'credit') committed = message.committed
})

{
	using stop = abortOnStop()
	let auth = createTopicAuth(process.env['YDB_CONNECTION_STRING']!)
	using driver = auth.createDriver()
	await driver.ready()

	let accepted = 0
	let acknowledged = 0
	using metrics = await monitor(name, 'write', stop.signal, () => ({
		started: accepted,
		completed: acknowledged,
	}))
	metrics.meter.createObservableGauge('sdk_topic_messages').addCallback((r) => {
		r.observe(accepted, { state: 'accepted', worker: name })
		r.observe(acknowledged, { state: 'acknowledged', worker: name })
	})

	let codecs = [RAW_CODEC, GZIP_CODEC, ZSTD_CODEC]
	let senders = Array.from({ length: partitions / writers }, (_, i) => {
		let partition = i * writers + index
		let id = producer(topic, partition)
		let writer = new TopicWriter(driver, {
			topic,
			producer: id,
			partitionId: BigInt(partition),
			codec: codecs[partition % codecs.length]!,
			gracefulShutdownTimeoutMs: drainMs,
		})
		return { id, writer, sequence: 0 }
	})

	let batch = windowSize / 4
	while (!stop.signal.aborted) {
		if (accepted - committed + batch > windowSize) {
			// oxlint-disable-next-line no-await-in-loop
			await once(port, 'message')
			continue
		}
		for (let i = 0; i < batch; i++) {
			let sender = senders[accepted % senders.length]!
			sender.writer.write(payload(sender.id, ++sender.sequence))
			accepted++
		}
		// oxlint-disable-next-line no-await-in-loop
		await Promise.all(
			senders.map(({ id, writer, sequence }) =>
				metrics.measure(id, async () => {
					let ack = await writer.flush()
					assert.equal(ack, BigInt(sequence), `Unconfirmed flush on ${id}`)
					return true
				})
			)
		)
		acknowledged = accepted
		port.postMessage({ type: 'supply', index, counts: senders.map((s) => s.sequence) })
	}
	await Promise.all(senders.map(({ writer }) => writer.close()))
	let result = {
		...metrics.finish(),
		accepted,
		acknowledged,
		tokenRenewal: auth.finish(),
		counts: senders.map((s) => s.sequence),
	}
	await shutdownTelemetry(name)
	port.postMessage({ type: 'result', result })
}
process.exit(0)
