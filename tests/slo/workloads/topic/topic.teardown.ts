import { workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { DropTopicRequestSchema, TopicServiceDefinition } from '@ydbjs/api/topic'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'
import { createTopicAuth } from '../../lib/topic-auth.ts'

import { installSafetyHandlers } from '../../lib/safety.ts'
import type { TopicWorkerData } from '../../lib/topic-options.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let data = workerData as TopicWorkerData | WorkerData
let topic = 'topic' in data ? data.topic : (data.params['topic'] ?? 'slo-topic')
{
	let auth = createTopicAuth(
		process.env['YDB_CONNECTION_STRING']!,
		data.params['auth'] === 'login'
	)
	using driver = auth.createDriver()
	let signal = AbortSignal.timeout('phaseTimeoutMs' in data ? data.phaseTimeoutMs : 30_000)
	await driver.ready(signal)
	if (!('runId' in data)) {
		await using sql = query(driver)
		await sql`DROP TOPIC IF EXISTS ${sql.identifier(topic)}`.signal(signal)
	} else {
		let service = driver.createClient(TopicServiceDefinition)
		let response = await service.dropTopic(
			create(DropTopicRequestSchema, {
				operationParams: { operationMode: OperationParams_OperationMode.SYNC },
				path: topic,
			}),
			{
				signal,
			}
		)
		if (!response.operation?.ready)
			throw new Error('DropTopic did not return a completed operation')
		if (response.operation.status !== StatusIds_StatusCode.SUCCESS)
			throw new YDBError(response.operation.status, response.operation.issues)
	}
	console.info('[topic.teardown] dropped %s', topic)
}
process.exit(0)
