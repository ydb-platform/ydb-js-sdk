import { randomUUID } from 'node:crypto'
import { create } from '@bufbuild/protobuf'
import {
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { afterEach, beforeEach, expect, inject, test } from 'vitest'
import { TopicWriter } from '../src/writer2/index.ts'
import { createTopicReader } from '../src/reader/index.js'

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})
await driver.ready()

// Generate unique topic name for each test
let testTopicName: string
let testConsumerName: string

beforeEach(async () => {
	testTopicName = `test-topic-writer2-${randomUUID()}`
	testConsumerName = `test-consumer-${Date.now()}`

	await driver.createClient(TopicServiceDefinition).createTopic(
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
	await driver.createClient(TopicServiceDefinition).dropTopic(
		create(DropTopicRequestSchema, {
			path: testTopicName,
		})
	)
})

test('messages written before initialization get correct seqno', async () => {
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producerId: `test-producer-${Date.now()}`,
	})

	// Write messages immediately after creating writer (before session initialization)
	writer.write(new TextEncoder().encode('Message 1'))
	writer.write(new TextEncoder().encode('Message 2'))
	writer.write(new TextEncoder().encode('Message 3'))

	// Wait for initialization and flush
	let lastSeqNo = await writer.flush()

	// After initialization, seqno should be recalculated based on server's lastSeqNo
	// So final seqno should be sequential and start from serverLastSeqNo + 1
	expect(lastSeqNo).toBeGreaterThan(0n)

	// Verify messages were written by reading them
	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let messagesRead = 0
	let seqNos: bigint[] = []

	for await (let batch of reader.read({ limit: 10, waitMs: 2000 })) {
		for (let msg of batch) {
			seqNos.push(msg.seqNo)
			let content = new TextDecoder().decode(msg.payload)
			expect(['Message 1', 'Message 2', 'Message 3']).toContain(content)
			messagesRead++
		}

		await reader.commit(batch)

		if (messagesRead >= 3) {
			break
		}
	}

	expect(messagesRead).toBe(3)
	// Verify seqno are sequential
	expect(seqNos.length).toBe(3)
	expect(seqNos[0]! + 1n).toBe(seqNos[1])
	expect(seqNos[1]! + 1n).toBe(seqNos[2])
	expect(seqNos[2]).toBe(lastSeqNo)
})

test('messages written before initialization are not dropped', async () => {
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producerId: `test-producer-${Date.now()}`,
	})

	// Write message immediately
	writer.write(new TextEncoder().encode('Test message'))

	// Flush to ensure message is sent
	await writer.flush()

	// Verify message was written (not dropped due to seqno comparison)
	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let messageFound = false
	let messagePayload: string | null = null
	for await (let batch of reader.read({ limit: 1, waitMs: 2000 })) {
		for (let msg of batch) {
			messagePayload = new TextDecoder().decode(msg.payload)
			if (messagePayload === 'Test message') {
				messageFound = true
				break
			}
		}

		await reader.commit(batch)

		if (messageFound) {
			break
		}
	}

	expect(messageFound).toBe(true)
	expect(messagePayload).toBe('Test message')
})

test('new writer continues seqno sequence after previous writer', { timeout: 15_000 }, async () => {
	let producerId = `test-producer-${Date.now()}`

	// First writer: write messages
	await using writer1 = new TopicWriter(driver, {
		topic: testTopicName,
		producerId,
	})

	writer1.write(new TextEncoder().encode('Writer1 Message 1'))
	writer1.write(new TextEncoder().encode('Writer1 Message 2'))
	let writer1LastSeqNo = await writer1.flush()

	expect(writer1LastSeqNo).toBeGreaterThan(0n)

	// Wait a bit to ensure messages are committed on server
	await new Promise((resolve) => setTimeout(resolve, 500))

	// Create new writer with same producerId - should continue seqno sequence
	await using writer2 = new TopicWriter(driver, {
		topic: testTopicName,
		producerId,
	})

	// Write messages immediately (before initialization)
	// These should get seqno starting from writer1LastSeqNo + 1 after initialization
	writer2.write(new TextEncoder().encode('Writer2 Message 1'))
	writer2.write(new TextEncoder().encode('Writer2 Message 2'))
	let writer2LastSeqNo = await writer2.flush()

	// Verify seqno are sequential and continue from writer1
	// This is the key test: writer2 should get lastSeqNo from server and continue sequence
	// After initialization, seqno for writer2's messages should be recalculated from serverLastSeqNo
	// writer2 wrote 2 messages, so lastSeqNo should be writer1LastSeqNo + 2
	expect(writer2LastSeqNo).toBe(writer1LastSeqNo + 2n)

	// Verify sequentiality: lastSeqNo should be exactly 2 more than writer1's lastSeqNo
	// (because writer2 wrote 2 messages)
	expect(writer2LastSeqNo).toBeGreaterThan(writer1LastSeqNo)
})
