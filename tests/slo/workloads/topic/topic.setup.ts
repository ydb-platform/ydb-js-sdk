import { CreateTopicRequestSchema, TopicServiceDefinition } from '@ydbjs/api/topic'
import { workerData } from 'node:worker_threads'

import { create } from '@bufbuild/protobuf'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'

import { installSafetyHandlers } from '../../lib/safety.ts'
import type { WorkerData } from '../../lib/worker-api.ts'

installSafetyHandlers()

let { params } = workerData as WorkerData
let topic = params['topic'] ?? 'slo-topic'
let consumer = params['consumer'] ?? 'slo-consumer'
let partitions = Number(params['partitions'] ?? 10)
if (!Number.isSafeInteger(partitions) || partitions <= 0)
	throw new RangeError('partitions must be a positive integer')

{
	let signal = AbortSignal.timeout(30_000)
	using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
	await driver.ready(signal)
	let service = driver.createClient(TopicServiceDefinition)

	await using sql = query(driver)
	await sql`DROP TOPIC IF EXISTS ${sql.identifier(topic)}`.signal(signal)

	let { operation } = await service.createTopic(
		create(CreateTopicRequestSchema, {
			operationParams: { operationMode: OperationParams_OperationMode.SYNC },
			path: topic,
			partitioningSettings: {
				minActivePartitions: BigInt(partitions),
				maxActivePartitions: BigInt(partitions),
			},
			consumers: [{ name: consumer }],
		}),
		{ signal }
	)

	if (!operation?.ready) throw new Error('CreateTopic did not return a completed operation')
	if (operation.status !== StatusIds_StatusCode.SUCCESS)
		throw new YDBError(operation.status, operation.issues)

	console.log(
		'[topic.setup] created %s (%d partitions, consumer %s)',
		topic,
		partitions,
		consumer
	)
}

process.exit(0)
