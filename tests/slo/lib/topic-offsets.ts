import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

import { create } from '@bufbuild/protobuf'
import { anyUnpack } from '@bufbuild/protobuf/wkt'
import { OperationParams_OperationMode, StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	DescribeConsumerRequestSchema,
	type DescribeConsumerResult,
	DescribeConsumerResultSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import type { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'

export type ReaderResult = { delivered: Map<string, bigint>; offsets: (bigint | undefined)[] }

export function readLag(acknowledged: bigint[], delivered: Map<string, bigint>) {
	let lag = 0n
	for (let [partition, sent] of acknowledged.entries()) {
		let read = delivered.get(`w-${partition}`) ?? 0n
		assert(read <= sent, `Partition ${partition}: read ${read}, acknowledged ${sent}`)
		lag += sent - read
	}
	return lag
}

export function pendingCommit(offsets: (bigint | undefined)[], stats: DescribeConsumerResult) {
	let committed: (bigint | undefined)[] = []
	for (let partition of stats.partitions) {
		committed[Number(partition.partitionId)] = partition.partitionConsumerStats?.committedOffset
	}
	for (let [p, offset] of offsets.entries()) {
		if (offset !== undefined && committed[p] !== offset)
			return `Partition ${p}: expected offset ${offset}, YDB reports ${committed[p]}`
	}
	return undefined
}

export async function verifyConsumerOffsets(
	driver: Driver,
	topic: string,
	consumer: string,
	offsets: (bigint | undefined)[],
	signal: AbortSignal
) {
	let service = driver.createClient(TopicServiceDefinition)
	let request = create(DescribeConsumerRequestSchema, {
		operationParams: { operationMode: OperationParams_OperationMode.SYNC },
		path: topic,
		consumer,
		includeStats: true,
	})
	let previous: string | undefined
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop
		let { operation } = await service.describeConsumer(request, { signal })
		assert(operation?.ready, 'DescribeConsumer is incomplete')
		if (operation.status !== StatusIds_StatusCode.SUCCESS)
			throw new YDBError(operation.status, operation.issues)
		let stats = operation.result && anyUnpack(operation.result, DescribeConsumerResultSchema)
		assert(stats, 'Invalid consumer statistics')
		let pending = pendingCommit(offsets, stats)
		if (!pending) return
		if (pending !== previous) console.warn('[topic] waiting for confirmation: %s', pending)
		previous = pending
		// oxlint-disable-next-line no-await-in-loop
		await delay(200, undefined, { signal })
	}
}
