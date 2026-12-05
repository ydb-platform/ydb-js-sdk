import { channel } from 'node:diagnostics_channel'
import { parentPort, workerData } from 'node:worker_threads'
import * as zlib from 'node:zlib'

import { ValueType } from '@opentelemetry/api'
import { createTopicAuth } from '../../lib/topic-auth.ts'
import { GZIP_CODEC, RAW_CODEC, ZSTD_CODEC } from '@ydbjs/topic/codec'
import { TopicWriter } from '@ydbjs/topic'
import * as hdr from 'hdr-histogram-js'

import { RateLimiter } from '../../lib/rate-limiter.ts'
import { TopicWindow } from '../../lib/topic-window.ts'
import { createTopicMemory } from '../../lib/topic-memory.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	meterProvider,
	registerLatencyGauges,
	registerMemoryUsage,
	registerOperationCounter,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import { TopicOracle } from '../../lib/topic-oracle.ts'
import { type TopicWorkerData, needsTopicProgress } from '../../lib/topic-options.ts'
import type { TopicWorkerControl } from '../../lib/topic-workers.ts'
import { abortOnStop } from '../../lib/worker-api.ts'

let options = workerData as TopicWorkerData & { writerIndex: number }
let { name, topic, partitions, codec, drainTimeoutMs } = options
let assigned = Array.from({ length: partitions }, (_, partition) => partition).filter(
	(partition) => partition % options.writerCount === options.writerIndex
)
let rps = options.rps / options.writerCount
let maxPendingMessages = Math.floor(options.maxPendingMessages / options.writerCount)
let { memory, stability, runtime } = await createTopicMemory(
	options.params,
	rps,
	maxPendingMessages
)
let stabilityResult: ReturnType<NonNullable<typeof stability>['finish']> | undefined
let oracle = new TopicOracle(options)
let accepted = Array<number>(partitions).fill(0)
let acknowledged = [...accepted]
let capacity = new TopicWindow(maxPendingMessages)
let producing = new AbortController()
let stop = abortOnStop(producing)
let io = new AbortController()
let failure: Error | undefined
let reconnects = 0
let tokenRenewal: ReturnType<ReturnType<typeof createTopicAuth>['finish']>
let activeFlushes = new Set<string>()
let fail = (error: unknown) => {
	failure ??= error instanceof Error ? error : new Error(String(error))
	producing.abort(failure)
	io.abort(failure)
	parentPort!.postMessage({ type: 'result', success: false, error: failure.message })
}
installSafetyHandlers('log', (_, error) => fail(error))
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
	if (message.type === 'committed') {
		try {
			capacity.commit(
				assigned.reduce((sum, partition) => sum + message.counts[partition]!, 0)
			)
		} catch (error) {
			fail(error)
		}
	}
})
let checkpoint = () => ({ accepted: [...accepted], acknowledged: [...acknowledged] })
let report = () => {
	if (needsTopicProgress(options))
		parentPort!.postMessage({ type: 'checkpoint', checkpoint: checkpoint() })
}
let meter = meterProvider.getMeter('topic-write-meter')
meter.createObservableGauge('sdk_topic_messages', { valueType: ValueType.INT }).addCallback((r) => {
	for (let [state, counts] of Object.entries({ accepted, acknowledged })) {
		r.observe(
			counts.reduce((sum, count) => sum + count, 0),
			{ state, worker: name }
		)
	}
})
let operations = registerOperationCounter(meter, { worker: name, operation_type: 'write' })
let attempts = meter.createCounter('sdk_retry_attempts_total')
let latency = hdr.build({ highestTrackableValue: 600_000_000, numberOfSignificantValueDigits: 3 })
registerLatencyGauges(meter, latency, {
	worker: name,
	operation_type: 'write',
	operation_status: 'success',
})
registerMemoryUsage(meter, name, memory)
let barrier = Promise.resolve()
let barrierPending = false
let progress: ReturnType<typeof setInterval> | undefined
try {
	let auth = createTopicAuth(
		process.env['YDB_CONNECTION_STRING']!,
		options.params['auth'] === 'login'
	)
	using driver = auth.createDriver()
	await driver.ready(io.signal)
	let codecs = [RAW_CODEC, GZIP_CODEC]
	if (typeof zlib.zstdCompressSync === 'function') codecs.push(ZSTD_CODEC)
	else if (codec === 'zstd')
		throw new Error('ZSTD requires a runtime with node:zlib Zstandard support')
	let writers = new Map<number, TopicWriter>()
	let reconnect = channel('ydb:topic.writer.reconnecting')
	let onReconnect = (event: unknown) => {
		let info = event as { driver: unknown; producer: string }
		if (info.driver !== driver.identity) {
			return
		}
		reconnects++
		if (activeFlushes.has(info.producer)) {
			attempts.add(1, { worker: name, operation_type: 'write' })
		}
	}
	reconnect.subscribe(onReconnect)
	using _ = {
		[Symbol.dispose]() {
			reconnect.unsubscribe(onReconnect)
			for (let writer of writers.values()) {
				writer.destroy()
			}
		},
	}
	for (let partition of assigned) {
		writers.set(
			partition,
			new TopicWriter(driver, {
				topic,
				producer: oracle.producerId(partition),
				partitionId: BigInt(partition),
				codec:
					codec === 'mixed'
						? codecs[partition % codecs.length]!
						: { raw: RAW_CODEC, gzip: GZIP_CODEC, zstd: ZSTD_CODEC }[codec]!,
				gracefulShutdownTimeoutMs: drainTimeoutMs,
			})
		)
	}
	let flush = async () => {
		let targets = [...accepted]
		report()
		await Promise.all(
			[...writers].map(async ([partition, writer]) => {
				let target = targets[partition]!
				if (target === acknowledged[partition]) return
				let producer = oracle.producerId(partition)
				let start = performance.now()
				activeFlushes.add(producer)
				attempts.add(1, { worker: name, operation_type: 'write' })
				try {
					let confirmed = await writer.flush(io.signal)
					if (confirmed !== BigInt(target))
						throw new Error(
							`Partition ${partition}: flush acknowledged ${confirmed}, expected ${target}`
						)
					acknowledged[partition] = target
					operations.add(1, {
						worker: name,
						operation_type: 'write',
						operation_status: 'success',
					})
					latency.recordValue(Math.round((performance.now() - start) * 1000))
					observeLatency(start)
				} catch (error) {
					operations.add(1, {
						worker: name,
						operation_type: 'write',
						operation_status: 'error',
					})
					throw error
				} finally {
					activeFlushes.delete(producer)
				}
			})
		)
		report()
	}
	let producingAt = performance.now()
	progress = setInterval(() => {
		report()
		if (stability && !producing.signal.aborted) {
			try {
				let window = stability.observe({
					elapsedMs: performance.now() - producingAt,
					started: accepted.reduce((sum, count) => sum + count, 0),
					completed: acknowledged.reduce((sum, count) => sum + count, 0),
					memory: memory(),
				})
				if (window) {
					console.info('[%s.stability] %s', name, JSON.stringify(window))
				}
			} catch (error) {
				fail(error)
			}
		}
		if (rps === 0 || barrierPending || io.signal.aborted) {
			return
		}
		barrierPending = true
		barrier = flush()
			.catch(fail)
			.finally(() => {
				barrierPending = false
			})
	}, 1000)
	let limiter = new RateLimiter(rps)
	let round = 0
	// Leave room for later batches while the reader commits earlier ones.
	let batchMessages = Math.max(1, Math.min(1000, Math.floor(maxPendingMessages / 4)))
	while (!producing.signal.aborted) {
		try {
			// oxlint-disable-next-line no-await-in-loop
			await (rps === 0
				? capacity.wait(round, producing.signal)
				: limiter.wait(producing.signal))
		} catch (error) {
			if (producing.signal.aborted) {
				break
			}
			throw error
		}
		let partition = assigned[round++ % assigned.length]!
		let sequence = accepted[partition]! + 1
		writers.get(partition)!.write(oracle.createPayload(partition, sequence))
		accepted[partition] = sequence

		if (rps === 0 && round % batchMessages === 0) {
			// oxlint-disable-next-line no-await-in-loop
			await flush()
		}
	}
	clearInterval(progress)
	await barrier
	io.signal.throwIfAborted()
	await flush()
	await Promise.all([...writers.values()].map((writer) => writer.close(io.signal)))
	tokenRenewal = auth.finish()
	stabilityResult = stability?.finish()
} catch (error) {
	fail(error)
} finally {
	stop[Symbol.dispose]()
	clearInterval(progress)
	io.abort()
	await barrier
}
parentPort!.postMessage({
	type: 'result',
	success: !failure,
	error: failure?.message,
	checkpoint: checkpoint(),
	reconnects,
	stability: stabilityResult,
	tokenRenewal,
	runtime,
	drainedMemory: memory(),
})
await shutdownTelemetry(name)
process.exit(failure ? 1 : 0)
