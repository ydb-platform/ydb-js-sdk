import { parentPort, workerData } from 'node:worker_threads'

import { Driver } from '@ydbjs/core'
import { TopicWriter } from '@ydbjs/topic'
import { GZIP_CODEC, RAW_CODEC, ZSTD_CODEC } from '@ydbjs/topic/codec'

import { openTopicMetrics } from '../../lib/telemetry.ts'
import { type WorkerData, abortOnStop, runPaced } from '../../lib/worker-api.ts'

let { name, params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let partitions = Number(params['partitions'] ?? 10)
let rps = Number(params['rps'] ?? 100)
let payload = new Uint8Array(Number(params['size'] ?? 1024))
let codecs = [RAW_CODEC, GZIP_CODEC, ZSTD_CODEC]

{
	await using metrics = openTopicMetrics(name, 'write')
	using stop = abortOnStop()
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(stop.signal)

	using stack = new DisposableStack()
	let writers = new Array<TopicWriter>(partitions)
	for (let i = 0; i < partitions; i++) {
		let writer = new TopicWriter(driver, {
			topic,
			producer: `w-${i}`,
			partitionId: BigInt(i),
			codec: params['codec'] === 'raw' ? RAW_CODEC : codecs[i % codecs.length]!,
		})
		writers[i] = stack.use(writer)
	}

	let acknowledged = Array<bigint>(partitions).fill(0n)
	let next = 0
	async function write() {
		let partition = next++ % partitions
		let writer = writers[partition]!
		using operation = metrics.start()
		writer.write(payload)
		await writer.flush()
		acknowledged[partition]!++
		metrics.message()
		operation.outcome = 'success'
	}

	console.info('[topic.write] %d producers at %d RPS total (topic=%s)', partitions, rps, topic)
	await runPaced(rps, write, stop.signal)
	await Promise.all(writers.map((writer) => writer.close()))
	parentPort!.postMessage(acknowledged)
}

process.exit(0)
