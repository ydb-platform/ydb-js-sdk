import assert from 'node:assert/strict'
import { workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { DropTopicRequestSchema, TopicServiceDefinition } from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'

import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'

{
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	let signal = AbortSignal.timeout(12_000)
	await driver.ready(signal)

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
