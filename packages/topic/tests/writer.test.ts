import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, inject, test } from 'vitest'

import { create } from '@bufbuild/protobuf'
import {
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { TopicWriter } from '@ydbjs/topic'

import { createTopicReader } from '../src/reader/index.js'
import { createTopicWriter } from '../src/writer/index.js'

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})
await driver.ready()

let topicService = driver.createClient(TopicServiceDefinition)

// Generate unique topic name for each test
let testTopicName: string
let testConsumerName: string

beforeEach(async () => {
	testTopicName = `test-topic-writer-${randomUUID()}`
	testConsumerName = `test-consumer-${Date.now()}`

	await topicService.createTopic(
		create(CreateTopicRequestSchema, {
			path: testTopicName,
			partitioningSettings: {
				minActivePartitions: 1n,
				maxActivePartitions: 100n,
			},
			consumers: [
				{
					name: testConsumerName,
				},
			],
		})
	)
})

afterEach(async () => {
	await topicService.dropTopic(
		create(DropTopicRequestSchema, {
			path: testTopicName,
		})
	)
})

test('writes single message to topic', async () => {
	await using writer = createTopicWriter(driver, { topic: testTopicName })

	let seqNo = writer.write(new TextEncoder().encode('Hallo, YDB!'))
	expect(seqNo).toBeGreaterThan(0n)

	let lastSeqNo = await writer.flush()
	expect(lastSeqNo).toBeGreaterThan(0n)

	expect(seqNo).toBe(lastSeqNo)
})

test('messages written before initialization are properly renumbered', async ({ signal }) => {
	let options = { topic: testTopicName, producer: 'resumed-producer' }
	let lastAck: bigint
	{
		using writer = new TopicWriter(driver, options)
		writer.write(Buffer.from('first'))
		writer.write(Buffer.from('second'))
		lastAck = await writer.flush(signal)
		expect(lastAck).toBe(2n)
		await writer.close(signal)
	}
	{
		await using replacement = createTopicWriter(driver, options)
		replacement.write(Buffer.from('third'))
		replacement.write(Buffer.from('fourth'))
		expect(await replacement.flush()).toBe(lastAck + 2n)
		await replacement.close()
	}

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})
	let received: Array<[bigint, string]> = []
	for await (let batch of reader.read({ limit: 4, waitMs: 2000, signal })) {
		for (let message of batch)
			received.push([message.seqNo, Buffer.from(message.payload).toString()])
		await reader.commit(batch)
		if (received.length >= 4) break
	}
	expect(received).toEqual([
		[1n, 'first'],
		[2n, 'second'],
		[3n, 'third'],
		[4n, 'fourth'],
	])
})
