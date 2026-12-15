import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	Codec,
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { YDBError } from '@ydbjs/error'

import { verifyConsumerOffsets } from '../../lib/topic-offsets.ts'
import { WorkerGroup } from '../../lib/worker-lifecycle.ts'
import { createTopicAuth } from './lib/auth.ts'
import { consumer, partitions, writers } from './lib/partition.ts'
import { supervise } from './lib/supervise.ts'

let topic = 'slo-nightly-' + randomUUID()
let duration = Number(process.env['WORKLOAD_DURATION'] ?? 14400)
let output = process.env['TOPIC_RESULT_FILE'] ?? '/tmp/topic-result.json'

async function run() {
	let auth = createTopicAuth(process.env['YDB_CONNECTION_STRING']!)
	using driver = auth.createDriver()
	let setup = AbortSignal.timeout(12_000)
	await driver.ready(setup)
	let service = driver.createClient(TopicServiceDefinition)
	let operationParams = { operationMode: OperationParams_OperationMode.SYNC }
	let created = await service.createTopic(
		create(CreateTopicRequestSchema, {
			operationParams,
			path: topic,
			partitioningSettings: {
				minActivePartitions: BigInt(partitions),
				maxActivePartitions: BigInt(partitions),
			},
			partitionWriteSpeedBytesPerSecond: 52_428_800n,
			retentionStorageMb: 512n,
			supportedCodecs: { codecs: [Codec.RAW, Codec.GZIP, Codec.ZSTD] },
			consumers: [{ name: consumer }],
		}),
		{ signal: setup }
	)
	assert(created.operation?.ready, 'Topic creation is incomplete')
	if (created.operation.status !== StatusIds_StatusCode.SUCCESS)
		throw new YDBError(created.operation.status, created.operation.issues)

	await using group = new WorkerGroup()
	let start = Date.now()
	let readerData = { name: 'topic.read', params: {}, topic }
	let reader = group.start('topic-nightly.read', readerData)
	let producers = Array.from({ length: writers }, (_, index) => {
		let data = { name: `topic.write.${index}`, params: {}, topic, index }
		return group.start('topic-nightly.write', data)
	})
	let { read, write } = await supervise(reader, producers, duration * 1000, (offsets, signal) =>
		verifyConsumerOffsets(driver, topic, consumer, offsets, signal)
	)
	let elapsedMs = Date.now() - start
	let dropped = await service.dropTopic(
		create(DropTopicRequestSchema, { operationParams, path: topic }),
		{ signal: AbortSignal.timeout(12_000) }
	)
	assert(dropped.operation?.ready, 'Topic deletion is incomplete')
	if (dropped.operation.status !== StatusIds_StatusCode.SUCCESS)
		throw new YDBError(dropped.operation.status, dropped.operation.issues)
	let committed = read.counts.reduce((sum, n) => sum + n, 0)
	return {
		topic,
		success: true,
		elapsedMs,
		runtime: {
			name: process.versions['bun'] ? 'bun' : 'node',
			version: process.versions['bun'] ?? process.version,
		},
		totals: {
			accepted: write.reduce((sum, w) => sum + w.accepted, 0),
			acknowledged: write.reduce((sum, w) => sum + w.acknowledged, 0),
			delivered: read.delivered.reduce((sum, n) => sum + n, 0),
			committed,
			duplicates: read.duplicates,
		},
		stability: { workers: { read: read.stability, write: write.map((r) => r.stability) } },
		tokenRenewal: { read: read.tokenRenewal, write: write.map((r) => r.tokenRenewal) },
		drainedMemory: { read: read.drainedMemory, write: write.map((r) => r.drainedMemory) },
		reconnects: {
			reader: read.reconnects,
			writer: write.reduce((sum, r) => sum + r.reconnects, 0),
		},
	}
}

try {
	let result = await run()
	console.info('[topic.result] %s', JSON.stringify(result))
	await writeFile(output, JSON.stringify(result))
} catch (error) {
	await writeFile(output, JSON.stringify({ topic, success: false, errors: [String(error)] }))
	throw error
}
