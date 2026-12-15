import assert from 'node:assert/strict'
import { parentPort, workerData } from 'node:worker_threads'

import type { TopicMessage } from '@ydbjs/topic/message'
import { createTopicReader } from '@ydbjs/topic/reader'

import { shutdownTelemetry } from '../../lib/telemetry.ts'
import { abortOnStop } from '../../lib/worker-api.ts'
import { createTopicAuth } from './lib/auth.ts'
import { monitor } from './lib/monitor.ts'
import { Partition, consumer, partitions, writers } from './lib/partition.ts'
import { isPartitionRevokedError } from './lib/revoked.ts'

let { name, topic } = workerData as { name: string; topic: string }
let port = parentPort!
let progress = Array.from({ length: partitions }, (_, i) => new Partition(topic, i))
let acknowledged = Array<number>(partitions).fill(0)
let drained = new AbortController()
port.on('message', (message) => {
	if (message.type === 'finish') drained.abort()
	if (message.type === 'supply') {
		for (let [i, count] of message.counts.entries())
			acknowledged[i * writers + message.index] = count
	}
})

let sum = (field: 'committed' | 'duplicates' | 'delivered' | 'ranges') =>
	progress.reduce((total, p) => total + p[field], 0)
let available = () =>
	progress.reduce((n, p, i) => n + Math.max(0, acknowledged[i]! - p.delivered), 0)

{
	using stop = abortOnStop()
	let auth = createTopicAuth(process.env['YDB_CONNECTION_STRING']!)
	using driver = auth.createDriver()
	await driver.ready()

	using metrics = await monitor(name, 'read', stop.signal, () => ({
		started: sum('delivered') + available(),
		completed: sum('committed'),
		available: available(),
	}))
	metrics.meter.createObservableGauge('sdk_topic_messages').addCallback((r) => {
		for (let state of ['delivered', 'committed', 'duplicates'] as const)
			r.observe(sum(state), { state })
	})
	metrics.meter.createObservableGauge('sdk_topic_pending').addCallback((r) => {
		r.observe(available(), { state: 'acknowledgedUndelivered' })
		r.observe(sum('delivered') - sum('committed'), { state: 'uncommitted' })
	})
	metrics.meter
		.createObservableGauge('sdk_topic_verifier_entries')
		.addCallback((r) => r.observe(sum('ranges')))

	using reader = createTopicReader(driver, {
		topic,
		consumer,
		async onPartitionSessionStart(session, offset) {
			progress[Number(session.partitionId)]!.confirm(offset)
		},
		onCommittedOffset(session, offset) {
			progress[Number(session.partitionId)]!.confirm(offset)
		},
	})

	let iterator = reader.read({ waitMs: 1000 })[Symbol.asyncIterator]()
	let lastCommit = 0
	try {
		while (!drained.signal.aborted) {
			// oxlint-disable-next-line no-await-in-loop
			await metrics.measure('reader', async () => {
				let batch = await iterator.next()
				assert(!batch.done, 'Reader exited before the final commits')
				let groups = new Map<
					NonNullable<ReturnType<TopicMessage['partitionSession']['deref']>>,
					TopicMessage[]
				>()
				for (let message of batch.value) {
					let session = message.partitionSession.deref()
					assert(session && message.offset !== undefined, 'Missing partition or offset')
					progress[Number(session.partitionId)]!.observe(
						message.producer,
						message.payload,
						message.offset
					)
					let group = groups.get(session)
					if (group) group.push(message)
					else groups.set(session, [message])
				}

				// Concurrent commits share an acknowledgement. Isolate reassigned partitions.
				let success = true
				for (let messages of groups.values()) {
					try {
						// oxlint-disable-next-line no-await-in-loop
						await reader.commit(messages)
					} catch (error) {
						if (!isPartitionRevokedError(error) || messages.every((m) => m.alive))
							throw error
						success = false
					}
				}
				return success
			})
			let committed = sum('committed')
			if (committed !== lastCommit) {
				port.postMessage({ type: 'committed', counts: progress.map((p) => p.committed) })
				lastCommit = committed
			}
		}
	} finally {
		await iterator.return?.()
	}
	await reader.close()
	let result = {
		...metrics.finish(),
		tokenRenewal: auth.finish(),
		counts: progress.map((p) => p.committed),
		delivered: progress.map((p) => p.delivered),
		offsets: progress.map((p) => p.nextOffset),
		duplicates: sum('duplicates'),
	}
	await shutdownTelemetry(name)
	port.postMessage({ type: 'result', result })
}
process.exit(0)
