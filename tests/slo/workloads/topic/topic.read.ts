import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { anyUnpack } from '@bufbuild/protobuf/wkt'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	DescribeConsumerRequestSchema,
	DescribeConsumerResultSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { YDBError } from '@ydbjs/error'
import { ValueType } from '@opentelemetry/api'
import { Driver } from '@ydbjs/core'
import { type TopicPartitionSession, createTopicReader } from '@ydbjs/topic/reader'
import type { TopicMessage } from '@ydbjs/topic/message'
import * as hdr from 'hdr-histogram-js'

import { isPartitionRevokedError } from '../../lib/topic-errors.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	meterProvider,
	registerLatencyGauges,
	registerMemoryUsage,
	registerOperationCounter,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import {
	type TopicObservation,
	TopicOracle,
	type TopicOracleSnapshot,
} from '../../lib/topic-oracle.ts'
import type { TopicWorkerData } from '../../lib/topic-options.ts'
import type { TopicWorkerControl } from '../../lib/topic-workers.ts'
import { isAbortedBySignal } from '../../lib/worker-api.ts'

let options = workerData as TopicWorkerData
let { name, topic, consumer } = options
let oracle = new TopicOracle(options)
let reading = new AbortController()
let io = new AbortController()
let failure: Error | undefined
let summary: TopicOracleSnapshot | undefined
let activeRead = false
let reconnects = 0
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
installSafetyHandlers('log', (_, error) => fail(error))
parentPort!.on('message', (message: TopicWorkerControl) => {
	if (message.type !== 'checkpoint') return
	try {
		oracle.updateWriter(message.checkpoint, message.final)
		finishRead()
	} catch (error) {
		fail(error)
	}
})
let meter = meterProvider.getMeter('topic-read-meter')
let operations = registerOperationCounter(meter, { operation_type: 'read' })
let attempts = meter.createCounter('sdk_retry_attempts_total')
let latency = hdr.build({ highestTrackableValue: 600_000_000, numberOfSignificantValueDigits: 3 })
registerLatencyGauges(meter, latency, { operation_type: 'read', operation_status: 'success' })
registerMemoryUsage(meter, name, () => {
	let { rss, heapUsed, external, arrayBuffers } = process.memoryUsage()
	return { rss, heapUsed, external, arrayBuffers }
})
meter.createObservableGauge('sdk_topic_messages', { valueType: ValueType.INT }).addCallback((r) => {
	let totals = oracle.snapshot().totals
	for (let state of ['delivered', 'committed', 'duplicates'] as const)
		r.observe(totals[state], { state })
})
let progress: ReturnType<typeof setInterval> | undefined
try {
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(io.signal)
	let reconnect = channel('ydb:topic.reader.reconnecting')
	let onReconnect = (event: unknown) => {
		if ((event as { driver: unknown }).driver !== driver.identity) return
		reconnects++
		if (activeRead) attempts.add(1, { operation_type: 'read' })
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
	abortReader = (error) => reader.destroy(error)
	progress = setInterval(() => {
		let { delivered, committed, duplicates } = oracle.snapshot().totals
		console.info(
			'[topic.progress] %s',
			JSON.stringify({ delivered, committed, duplicates, reconnects })
		)
	}, 10_000)
	let iterator = reader
		.read({ batchWindowMs: 1000, signal: reading.signal })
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
				TopicPartitionSession,
				{ messages: TopicMessage[]; observed: TopicObservation[] }
			>()
			for (let message of result.value) {
				let session = message.partitionSession.deref()
				if (!session || message.offset === undefined)
					throw new Error('Delivered message has no partition or offset')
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
				} catch (error) {
					let revoked = isPartitionRevokedError(error)
					if (
						reading.signal.aborted ||
						!revoked ||
						group.messages.every((message) => message.alive)
					)
						throw error
					committedBatch = false
				}
			}
			operations.add(1, {
				operation_type: 'read',
				operation_status: committedBatch ? 'success' : 'error',
			})
			if (committedBatch) latency.recordValue(Math.round((performance.now() - start) * 1000))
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
	await reader.close()
	let service = driver.createClient(TopicServiceDefinition)
	let request = create(DescribeConsumerRequestSchema, {
		operationParams: { operationMode: OperationParams_OperationMode.SYNC },
		path: topic,
		consumer,
		includeStats: true,
	})
	let previousMismatch: string | undefined
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop
		let { operation } = await service.describeConsumer(request, { signal: io.signal })
		if (!operation?.ready)
			throw new Error('DescribeConsumer did not return a completed operation')
		if (operation.status !== StatusIds_StatusCode.SUCCESS)
			throw new YDBError(operation.status, operation.issues)
		let stats = operation.result && anyUnpack(operation.result, DescribeConsumerResultSchema)
		if (!stats) throw new Error('DescribeConsumer returned an invalid result')
		let committed: (bigint | undefined)[] = []
		for (let partition of stats.partitions) {
			committed[Number(partition.partitionId)] =
				partition.partitionConsumerStats?.committedOffset
		}
		let result = oracle.finish(committed)
		if (!('pendingServerCommit' in result)) {
			summary = result
			break
		}
		if (result.pendingServerCommit !== previousMismatch)
			console.warn('[topic.read] %s', result.pendingServerCommit)
		previousMismatch = result.pendingServerCommit
		// oxlint-disable-next-line no-await-in-loop
		await delay(200, undefined, { signal: io.signal })
	}
} catch (error) {
	fail(error)
} finally {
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
})
process.exit(failure ? 1 : 0)
