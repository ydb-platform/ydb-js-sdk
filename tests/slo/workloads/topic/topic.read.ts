import { channel } from 'node:diagnostics_channel'
import { parentPort, workerData } from 'node:worker_threads'

import { ValueType } from '@opentelemetry/api'

import { createTopicAuth } from '../../lib/topic-auth.ts'
import { createTopicReader } from '@ydbjs/topic/reader'
import type { TopicMessage } from '@ydbjs/topic/message'
import * as hdr from 'hdr-histogram-js'

import { isPartitionRevokedError } from '../../lib/topic-errors.ts'
import { createTopicMemory } from '../../lib/topic-memory.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	meterProvider,
	registerLatencyGauges,
	registerMemoryUsage,
	registerOperationCounter,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import { type TopicObservation, TopicOracle } from '../../lib/topic-oracle.ts'
import { type TopicWorkerData, needsTopicProgress } from '../../lib/topic-options.ts'
import type { TopicWorkerControl } from '../../lib/topic-workers.ts'
import { abortOnStop, isAbortedBySignal } from '../../lib/worker-api.ts'

let options = workerData as TopicWorkerData
let { name, topic, consumer } = options
let { memory, stability, runtime } = await createTopicMemory(
	options.params,
	options.rps,
	options.maxPendingMessages
)
let stabilityResult: ReturnType<NonNullable<typeof stability>['finish']> | undefined
let oracle = new TopicOracle(options)
let producing = new AbortController()
let stop = abortOnStop(producing)
let reading = new AbortController()
let io = new AbortController()
let failure: Error | undefined
let summary: ReturnType<TopicOracle['finish']> | undefined
let activeRead = false
let reconnects = 0
let tokenRenewal: ReturnType<ReturnType<typeof createTopicAuth>['finish']>
let abortReader: (error: unknown) => void = () => {}
let fail = (error: unknown) => {
	failure ??= error instanceof Error ? error : new Error(String(error))
	oracle.fail(failure.message)
	reading.abort(failure)
	io.abort(failure)
	abortReader(failure)
	parentPort!.postMessage({ type: 'result', success: false, error: failure.message })
}
let finishRead = () => {
	if (oracle.drained) reading.abort()
}
installSafetyHandlers('log', (kind, error) => fail(error ?? kind))
let observeLatency = (start: number) => {
	if (producing.signal.aborted) {
		return
	}
	try {
		stability?.recordLatency(performance.now() - start)
	} catch (error) {
		fail(error)
	}
}

parentPort!.on('message', (message: TopicWorkerControl) => {
	if (message.type !== 'checkpoint') {
		return
	}
	try {
		oracle.updateWriter(message.checkpoint, message.final)
		finishRead()
	} catch (error) {
		fail(error)
	}
})
let meter = meterProvider.getMeter('topic-read-meter')
meter.createObservableCounter('sdk_process_cpu_time', { unit: 's' }).addCallback((result) => {
	for (let [mode, microseconds] of Object.entries(process.cpuUsage())) {
		result.observe(microseconds / 1_000_000, { mode })
	}
})
let operations = registerOperationCounter(meter, { operation_type: 'read' })
let attempts = meter.createCounter('sdk_retry_attempts_total')
let latency = hdr.build({ highestTrackableValue: 600_000_000, numberOfSignificantValueDigits: 3 })
registerLatencyGauges(meter, latency, { operation_type: 'read', operation_status: 'success' })
registerMemoryUsage(meter, name, memory)
meter.createObservableGauge('sdk_topic_messages', { valueType: ValueType.INT }).addCallback((r) => {
	let totals = oracle.snapshot().totals
	for (let state of ['delivered', 'committed', 'duplicates'] as const)
		r.observe(totals[state], { state })
})
if (needsTopicProgress(options))
	meter
		.createObservableGauge('sdk_topic_pending', { valueType: ValueType.INT })
		.addCallback((r) => {
			for (let [state, count] of Object.entries(oracle.snapshot().pending)) {
				r.observe(count, { state })
			}
		})
meter
	.createObservableGauge('sdk_topic_verifier_entries', { valueType: ValueType.INT })
	.addCallback((r) => r.observe(oracle.retainedEntries))
let progress: ReturnType<typeof setInterval> | undefined
try {
	let auth = createTopicAuth(
		process.env['YDB_CONNECTION_STRING']!,
		options.params['auth'] === 'login'
	)
	using driver = auth.createDriver()
	await driver.ready(io.signal)
	let reconnect = channel('ydb:topic.reader.reconnecting')
	let onReconnect = (event: unknown) => {
		if ((event as { driver: unknown }).driver !== driver.identity) {
			return
		}
		reconnects++
		if (activeRead) {
			attempts.add(1, { operation_type: 'read' })
		}
	}
	reconnect.subscribe(onReconnect)
	using _ = {
		[Symbol.dispose]() {
			reconnect.unsubscribe(onReconnect)
		},
	}
	let confirm = (partition: bigint, offset: bigint) => {
		try {
			oracle.confirmCommittedOffset(Number(partition), offset)
			if (options.rps === 0) {
				parentPort!.postMessage({
					type: 'committed',
					counts: oracle.snapshot().producers.map((producer) => producer.committed),
				})
			}
			finishRead()
		} catch (error) {
			fail(error)
		}
	}
	using reader = createTopicReader(driver, {
		topic,
		consumer,
		onPartitionSessionStart: async (session, offset) => {
			confirm(session.partitionId, offset)
		},
		onCommittedOffset: (session, offset) => {
			confirm(session.partitionId, offset)
		},
	})
	abortReader = (error) =>
		reader.destroy(error instanceof Error ? error : new Error(String(error)))
	let producingAt = performance.now()
	let ticks = 0
	progress = setInterval(() => {
		let snapshot = oracle.snapshot()
		if (stability && !producing.signal.aborted) {
			try {
				// Writer checkpoints and read responses arrive through independent channels.
				let window = stability.observe({
					elapsedMs: performance.now() - producingAt,
					started: Math.max(snapshot.totals.accepted, snapshot.totals.delivered),
					completed: snapshot.totals.committed,
					...(options.rps === 0 && {
						available: snapshot.pending.acknowledgedUndelivered,
					}),
					memory: memory(),
				})
				if (window) {
					console.info('[topic.read.stability] %s', JSON.stringify(window))
				}
			} catch (error) {
				fail(error)
			}
		}
		if (++ticks % 10 === 0) {
			let { delivered, committed, duplicates } = snapshot.totals
			console.info(
				'[topic.progress] %s',
				JSON.stringify({ delivered, committed, duplicates, reconnects })
			)
		}
	}, 1000)
	let iterator = reader
		// In the v6 reader, limit ends the entire iterator after that many messages.
		.read({ waitMs: 1000, signal: reading.signal })
		// oxlint-disable-next-line no-unexpected-multiline
		[Symbol.asyncIterator]()
	try {
		while (!reading.signal.aborted) {
			activeRead = true
			attempts.add(1, { operation_type: 'read' })
			let start = performance.now()
			// oxlint-disable-next-line no-await-in-loop
			let result = await iterator.next()
			if (result.done) break
			let groups = new Map<
				NonNullable<ReturnType<TopicMessage['partitionSession']['deref']>>,
				{ messages: TopicMessage[]; observed: TopicObservation[] }
			>()
			for (let message of result.value) {
				let session = message.partitionSession.deref()
				if (!session || message.offset === undefined) {
					throw new Error('Delivered message has no partition or offset')
				}
				let observed = oracle.observe({
					payload: message.payload,
					producer: message.producer,
					partitionId: session.partitionId,
					offset: message.offset,
				})
				let group = groups.get(session)
				if (!group) {
					group = { messages: [], observed: [] }
					groups.set(session, group)
				}
				group.messages.push(message)
				group.observed.push(observed)
			}
			// Concurrent commit calls share a promise. Keep revoked partitions from hiding other ACKs.
			let committedBatch = true
			for (let group of groups.values()) {
				try {
					// oxlint-disable-next-line no-await-in-loop
					await reader.commit(group.messages)
					oracle.commit(group.observed)
					if (options.rps === 0) {
						parentPort!.postMessage({
							type: 'committed',
							counts: oracle
								.snapshot()
								.producers.map((producer) => producer.committed),
						})
					}
				} catch (error) {
					let revoked = isPartitionRevokedError(error)
					if (
						reading.signal.aborted ||
						!revoked ||
						group.messages.every((message) => message.alive)
					) {
						throw error
					}
					committedBatch = false
				}
			}
			operations.add(1, {
				operation_type: 'read',
				operation_status: committedBatch ? 'success' : 'error',
			})
			if (committedBatch) {
				latency.recordValue(Math.round((performance.now() - start) * 1000))
				observeLatency(start)
			}
			activeRead = false
			finishRead()
		}
	} catch (error) {
		if (!isAbortedBySignal(error, reading.signal)) {
			operations.add(1, { operation_type: 'read', operation_status: 'error' })
			fail(error)
		}
	} finally {
		activeRead = false
		await iterator.return?.()
	}
	io.signal.throwIfAborted()
	summary = oracle.finish()
	await reader.close()
	tokenRenewal = auth.finish()
	stabilityResult = stability?.finish()
} catch (error) {
	fail(error)
} finally {
	stop[Symbol.dispose]()
	clearInterval(progress)
	reading.abort()
	io.abort()
}
await shutdownTelemetry(name)
parentPort!.postMessage({
	type: 'result',
	success: !failure,
	error: failure?.message,
	summary,
	reconnects,
	stability: stabilityResult,
	tokenRenewal,
	runtime,
	drainedMemory: memory(),
})
process.exit(failure ? 1 : 0)
