import assert from 'node:assert/strict'
import { workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { DropTopicRequestSchema, TopicServiceDefinition } from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'

import { installSafetyHandlers } from '../../lib/safety.ts'
import { type ReaderResult, readLag, verifyConsumerOffsets } from '../../lib/topic-offsets.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params, results } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	let signal = AbortSignal.timeout(12_000)
	await driver.ready(signal)

	if (results) {
		let acknowledged = results.get('topic.write') as bigint[] | undefined
		let read = results.get('topic.read') as ReaderResult | undefined
		assert(acknowledged && read, 'Topic verification incomplete: missing final worker result')
		console.info(
			'[topic.teardown] reader lag: %s messages',
			readLag(acknowledged, read.delivered).toString()
		)
		await verifyConsumerOffsets(
			driver,
			topic,
			params['consumer'] ?? 'slo-consumer',
			read.offsets,
			signal
		)
	}

	let service = driver.createClient(TopicServiceDefinition)
	let { operation } = await service.dropTopic(
		create(DropTopicRequestSchema, {
			operationParams: { operationMode: OperationParams_OperationMode.SYNC },
			path: topic,
		}),
		{ signal }
	)
	assert(operation?.ready, 'Topic operation did not complete')
	if (operation.status !== StatusIds_StatusCode.SUCCESS) {
		throw new YDBError(operation.status, operation.issues)
	}

	console.info('[topic.teardown] dropped %s', topic)
}

process.exit(0)
