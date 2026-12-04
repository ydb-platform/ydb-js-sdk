import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, afterEach, beforeEach, expect, inject, test } from 'vitest'

import { create } from '@bufbuild/protobuf'
import {
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { TopicWriter } from '@ydbjs/topic'

import { GZIP_CODEC } from '../src/codec.ts'
import type { TopicMessage } from '../src/message.ts'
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
let testProducerName: string
afterAll(() => driver.close())

beforeEach(async () => {
	testTopicName = `test-topic-writer-${randomUUID()}`
	testConsumerName = `test-consumer-${Date.now()}`
	testProducerName = `test-producer-${Date.now()}`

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

let encode = function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text)
}

test('publishes isolated writes across idle intervals without an explicit flush', async (tc) => {
	let flushIntervalMs = 20
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		flushIntervalMs,
	})
	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})
	async function readOne() {
		for await (let batch of reader.read({ limit: 1, signal: tc.signal })) {
			if (!batch.length) continue
			await reader.commit(batch)
			return new TextDecoder().decode(batch[0]!.payload)
		}
		throw new Error('Reader finished before delivering the message')
	}

	writer.write(encode('first'))
	expect(await readOne()).toBe('first')
	await sleep(3 * flushIntervalMs, undefined, { signal: tc.signal })
	writer.write(encode('after idle'))
	expect(await readOne()).toBe('after idle')
})

test(
	'batches concurrent per-message commits behind one server acknowledgment',
	{ timeout: 30_000 },
	async (tc) => {
		let count = 100
		await using writer = new TopicWriter(driver, {
			topic: testTopicName,
			producer: testProducerName,
		})
		for (let index = 0; index < count; index++) {
			writer.write(encode(String(index)))
		}
		await writer.flush(tc.signal)

		await using reader = createTopicReader(driver, {
			topic: testTopicName,
			consumer: testConsumerName,
		})
		let messages: TopicMessage[] = []
		for await (let batch of reader.read({
			limit: count,
			waitMs: 1000,
			signal: tc.signal,
		})) {
			messages.push(...batch)
			if (messages.length >= count) {
				break
			}
		}
		expect(messages).toHaveLength(count)

		let commits: Promise<void>[] = []
		for (let message of messages) {
			commits.push(reader.commit(message))
		}
		expect(new Set(commits).size).toBe(1)
		await expect(Promise.all(commits)).resolves.toHaveLength(count)
	}
)

test('accepts 4096 metadata bytes and keeps writing after rejecting 4097', async (tc) => {
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})
	let payload = encode('metadata boundary')
	let metadataItems = { ключ: new Uint8Array(4088).fill(7) }
	let oversizedOptions = {
		seqNo: 99n,
		metadataItems: { ключ: new Uint8Array(4089) },
	}
	expect(() => writer.write(payload, oversizedOptions)).toThrow(/metadata.*4096/)

	writer.write(payload, { metadataItems })
	let lastSeqNo = await writer.flush(tc.signal)
	expect(lastSeqNo).toBe(1n)
	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})
	let received: TopicMessage | undefined
	for await (let batch of reader.read({ limit: 1, signal: tc.signal })) {
		if (batch.length === 0) continue
		received = batch[0]
		await reader.commit(batch)
		break
	}
	expect(received?.seqNo).toBe(1n)
	let receivedMetadata = received?.metadataItems ?? {}
	let metadataKeys = Object.keys(receivedMetadata)
	expect(metadataKeys).toEqual(['ключ'])
	let metadataValue = new Uint8Array(receivedMetadata.ключ!)
	expect(metadataValue).toEqual(metadataItems.ключ)
})

test('writes GZIP-compressed messages that read back decompressed', async (tc) => {
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		codec: GZIP_CODEC,
	})

	let payload = 'compress-me-'.repeat(500)
	writer.write(encode(payload))
	await writer.flush(tc.signal)

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let received: string | null = null
	for await (let batch of reader.read({ limit: 1, waitMs: 3000, signal: tc.signal })) {
		received = new TextDecoder().decode(batch[0]!.payload)
		await reader.commit(batch)
		break
	}

	// Written compressed, transparently decompressed by the reader.
	expect(received).toBe(payload)
})

test('accepts strictly increasing manual seqNos', async (tc) => {
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	writer.write(encode('m10'), { seqNo: 10n })
	writer.write(encode('m20'), { seqNo: 20n })

	expect(await writer.flush(tc.signal)).toBe(20n)
})

test('flushes pending messages on graceful close', async (tc) => {
	let writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	writer.write(encode('Buffered before close'))
	await writer.close(tc.signal)

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let found = false
	for await (let batch of reader.read({ limit: 1, waitMs: 2000, signal: tc.signal })) {
		for (let message of batch) {
			if (new TextDecoder().decode(message.payload) === 'Buffered before close') {
				found = true
			}
		}
		await reader.commit(batch)
		if (found) {
			break
		}
	}

	expect(found).toBe(true)
})

test('invokes onAck for every acknowledged message', async (tc) => {
	let acked: Array<[bigint, string]> = []
	await using writer = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		onAck: (seqNo, status) => acked.push([seqNo, status]),
	})

	writer.write(encode('a'))
	writer.write(encode('b'))
	writer.write(encode('c'))
	await writer.flush(tc.signal)

	acked.sort((a, b) => Number(a[0] - b[0]))
	expect(acked.map(([seqNo]) => seqNo)).toEqual([1n, 2n, 3n])
	expect(acked.every(([, status]) => status === 'written')).toBe(true)
})

test('deduplicates messages already written by the same producer', async (tc) => {
	// First writer commits manual seqNos 1..3.
	await using first = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})
	first.write(encode('one'), { seqNo: 1n })
	first.write(encode('two'), { seqNo: 2n })
	first.write(encode('three'), { seqNo: 3n })
	await first.flush(tc.signal)
	await first.close(tc.signal)

	// A second writer re-sending the same seqNos must be deduplicated server-side
	// (acked as skipped), not written twice.
	let acked: Array<[bigint, string]> = []
	await using second = new TopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		onAck: (seqNo, status) => acked.push([seqNo, status]),
	})
	second.write(encode('one-again'), { seqNo: 1n })
	second.write(encode('two-again'), { seqNo: 2n })
	await second.flush(tc.signal)

	expect(acked.sort(([left], [right]) => Number(left - right))).toEqual([
		[1n, 'skipped'],
		[2n, 'skipped'],
	])
})

test.for([1, 6])(
	'round-trips 48 MiB of RAW payload in %i messages at the buffer limit',
	async (count, tc) => {
		let totalBytes = 48 * 1024 * 1024
		let payload = new Uint8Array(totalBytes / count).fill(0x5a)
		let digest = createHash('sha256').update(payload).digest('hex')
		let metadataItems = { trace: new Uint8Array(256).fill(0x31) }
		await using writer = new TopicWriter(driver, {
			topic: testTopicName,
			producer: testProducerName,
			maxBufferBytes: BigInt(
				totalBytes + count * (Buffer.byteLength('trace') + metadataItems.trace.byteLength)
			),
		})
		for (let i = 0; i < count; i++) writer.write(payload, { metadataItems })
		expect(() => writer.write(new Uint8Array(1))).toThrow(/buffer is full/)
		expect(await writer.flush(tc.signal)).toBe(BigInt(count))
		await using reader = createTopicReader(driver, {
			topic: testTopicName,
			consumer: testConsumerName,
		})
		let received = 0
		for await (let batch of reader.read({
			limit: count,
			waitMs: 100,
			signal: tc.signal,
		})) {
			for (let message of batch) {
				expect(message.payload.byteLength).toBe(payload.byteLength)
				expect(createHash('sha256').update(message.payload).digest('hex')).toBe(digest)
				expect(Object.keys(message.metadataItems ?? {})).toEqual(['trace'])
				expect(new Uint8Array(message.metadataItems!.trace!)).toEqual(metadataItems.trace)
				expect(message.seqNo).toBe(BigInt(++received))
			}
			await reader.commit(batch)
			if (received === count) break
		}
		expect(received).toBe(count)
	}
)
