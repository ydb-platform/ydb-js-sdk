import assert from 'node:assert/strict'
import { workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Codec, CreateTopicRequestSchema, TopicServiceDefinition } from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'

import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let consumer = params['consumer'] ?? 'slo-consumer'
let partitions = Number(params['partitions'] ?? 10)

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	let signal = AbortSignal.timeout(12_000)
	await driver.ready(signal)

	let service = driver.createClient(TopicServiceDefinition)
	let { operation } = await service.createTopic(
		create(CreateTopicRequestSchema, {
			operationParams: { operationMode: OperationParams_OperationMode.SYNC },
			path: topic,
			partitioningSettings: {
				minActivePartitions: BigInt(partitions),
				maxActivePartitions: BigInt(partitions),
			},
			supportedCodecs: { codecs: [Codec.RAW, Codec.GZIP, Codec.ZSTD] },
			consumers: [{ name: consumer }],
		}),
		{ signal }
	)

	assert(operation?.ready, 'Topic operation did not complete')
	if (operation.status !== StatusIds_StatusCode.SUCCESS) {
		throw new YDBError(operation.status, operation.issues)
	}

	console.info(
		'[topic.setup] created %s (%d partitions, consumer %s)',
		topic,
		partitions,
		consumer
	)
}

process.exit(0)
