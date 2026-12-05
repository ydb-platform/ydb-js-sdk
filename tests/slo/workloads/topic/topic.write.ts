import { channel } from 'node:diagnostics_channel'
import { parentPort, workerData } from 'node:worker_threads'
import * as zlib from 'node:zlib'

import { ValueType } from '@opentelemetry/api'
import { Driver } from '@ydbjs/core'
import { GZIP_CODEC, RAW_CODEC, ZSTD_CODEC } from '@ydbjs/topic/codec'
import { TopicWriter } from '@ydbjs/topic'
import * as hdr from 'hdr-histogram-js'

import { RateLimiter } from '../../lib/rate-limiter.ts'
import { installSafetyHandlers } from '../../lib/safety.ts'
import {
	meterProvider,
	registerLatencyGauges,
	registerMemoryUsage,
	registerOperationCounter,
	shutdownTelemetry,
} from '../../lib/telemetry.ts'
import { TopicOracle } from '../../lib/topic-oracle.ts'
import type { TopicWorkerData } from '../../lib/topic-options.ts'
import { abortOnStop } from '../../lib/worker-api.ts'

let options = workerData as TopicWorkerData
let { name, topic, partitions, rps, codec, drainTimeoutMs } = options
let oracle = new TopicOracle(options)
let accepted = Array<number>(partitions).fill(0)
let acknowledged = [...accepted]
let producing = new AbortController()
let stop = abortOnStop(producing)
let io = new AbortController()
let failure: Error | undefined
let reconnects = 0
let activeFlushes = new Set<string>()
let fail = (error: unknown) => {
	failure ??= error instanceof Error ? error : new Error(String(error))
	producing.abort(failure)
	io.abort(failure)
	parentPort!.postMessage({ type: 'result', success: false, error: failure.message })
}
installSafetyHandlers('log', (_, error) => fail(error))
let checkpoint = () => ({ accepted: [...accepted], acknowledged: [...acknowledged] })
let meter = meterProvider.getMeter('topic-write-meter')
meter.createObservableGauge('sdk_topic_messages', { valueType: ValueType.INT }).addCallback((r) => {
	for (let [state, counts] of Object.entries({ accepted, acknowledged })) {
		r.observe(
			counts.reduce((sum, count) => sum + count, 0),
			{ state, worker: name }
		)
	}
})
let operations = registerOperationCounter(meter, { operation_type: 'write' })
let attempts = meter.createCounter('sdk_retry_attempts_total')
let latency = hdr.build({ highestTrackableValue: 600_000_000, numberOfSignificantValueDigits: 3 })
registerLatencyGauges(meter, latency, { operation_type: 'write', operation_status: 'success' })
registerMemoryUsage(meter, name, () => {
	let { rss, heapUsed, external, arrayBuffers } = process.memoryUsage()
	return { rss, heapUsed, external, arrayBuffers }
})
let barrier = Promise.resolve()
let barrierPending = false
let progress: ReturnType<typeof setInterval> | undefined
try {
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(io.signal)
	let codecs = [RAW_CODEC, GZIP_CODEC]
	if (typeof zlib.zstdCompressSync === 'function') codecs.push(ZSTD_CODEC)
	else if (codec === 'zstd')
		throw new Error('ZSTD requires a runtime with node:zlib Zstandard support')
	let writers: TopicWriter[] = []
	let reconnect = channel('ydb:topic.writer.reconnecting')
	let onReconnect = (event: unknown) => {
		let info = event as { driver: unknown; producer: string }
		if (info.driver !== driver.identity) return
		reconnects++
		if (activeFlushes.has(info.producer)) attempts.add(1, { operation_type: 'write' })
	}
	reconnect.subscribe(onReconnect)
	using _ = {
		[Symbol.dispose]() {
			reconnect.unsubscribe(onReconnect)
			for (let writer of writers) writer.destroy()
		},
	}
	for (let partition = 0; partition < partitions; partition++) {
		writers.push(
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

		await Promise.all(
			writers.map(async (writer, partition) => {
				let target = targets[partition]!
				if (target === acknowledged[partition]) return
				let producer = oracle.producerId(partition)
				let start = performance.now()
				activeFlushes.add(producer)
				attempts.add(1, { operation_type: 'write' })
				try {
					let confirmed = await writer.flush(io.signal)
					if (confirmed !== BigInt(target))
						throw new Error(
							`Partition ${partition}: flush acknowledged ${confirmed}, expected ${target}`
						)
					acknowledged[partition] = target
					operations.add(1, { operation_type: 'write', operation_status: 'success' })
					latency.recordValue(Math.round((performance.now() - start) * 1000))
				} catch (error) {
					operations.add(1, { operation_type: 'write', operation_status: 'error' })
					throw error
				} finally {
					activeFlushes.delete(producer)
				}
			})
		)
	}
	progress = setInterval(() => {
		if (barrierPending || io.signal.aborted) return
		barrierPending = true
		barrier = flush()
			.catch(fail)
			.finally(() => {
				barrierPending = false
			})
	}, 1000)
	let limiter = new RateLimiter(rps)
	let round = 0
	while (!producing.signal.aborted) {
		try {
			// oxlint-disable-next-line no-await-in-loop
			await limiter.wait(producing.signal)
		} catch (error) {
			if (producing.signal.aborted) break
			throw error
		}
		let partition = round++ % partitions
		let sequence = accepted[partition]! + 1
		writers[partition]!.write(oracle.createPayload(partition, sequence))
		accepted[partition] = sequence
	}
	clearInterval(progress)
	await barrier
	io.signal.throwIfAborted()
	await flush()
	await Promise.all(writers.map((writer) => writer.close(io.signal)))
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
})
await shutdownTelemetry(name)
process.exit(failure ? 1 : 0)
