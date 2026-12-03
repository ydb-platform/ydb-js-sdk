import {
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { create } from '@bufbuild/protobuf'
import { Driver } from '@ydbjs/core'
import { TopicWriter } from '@ydbjs/topic'
import { afterAll, afterEach, beforeEach, expect, inject, test } from 'vitest'

import { GZIP_CODEC } from '../src/codec.ts'
import type { TopicMessage } from '../src/message.ts'
import { createTopicReader } from '../src/reader/index.ts'
import { createTopicWriter } from '../src/writer/index.ts'

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})
afterAll(() => driver.close())
await driver.ready()

let testTopicName: string
let testConsumerName: string
let testProducerName: string

beforeEach(async () => {
	testTopicName = `test-topic-writer-${randomUUID()}`
	testConsumerName = `test-consumer-${Date.now()}`
	testProducerName = `test-producer-${Date.now()}`

	await driver.createClient(TopicServiceDefinition).createTopic(
		create(CreateTopicRequestSchema, {
			path: testTopicName,
			partitioningSettings: { minActivePartitions: 1n, maxActivePartitions: 100n },
			consumers: [{ name: testConsumerName }],
		})
	)
})

afterEach(async () => {
	await driver
		.createClient(TopicServiceDefinition)
		.dropTopic(create(DropTopicRequestSchema, { path: testTopicName }), {
			signal: AbortSignal.timeout(5000),
		})
})

let encode = function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text)
}

test('writes messages and reads them back in order', async () => {
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	writer.write(encode('Message 1'))
	writer.write(encode('Message 2'))
	writer.write(encode('Message 3'))

	let lastSeqNo = await writer.flush()
	expect(lastSeqNo).toBe(3n)

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let contents: string[] = []
	let seqNos: bigint[] = []
	for await (let batch of reader.read({ limit: 10, batchWindowMs: 2000 })) {
		for (let message of batch) {
			contents.push(new TextDecoder().decode(message.payload))
			seqNos.push(message.seqNo)
		}
		await reader.commit(batch)
		if (contents.length >= 3) {
			break
		}
	}

	expect(contents).toEqual(['Message 1', 'Message 2', 'Message 3'])
	expect(seqNos).toEqual([1n, 2n, 3n])
})

test('publishes isolated writes across idle intervals without an explicit flush', async (tc) => {
	let flushIntervalMs = 20
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		flushIntervalMs,
	})
	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})
	let messages = reader.read({ limit: 1, signal: tc.signal })[Symbol.asyncIterator]()
	try {
		writer.write(encode('first'))
		let first = await messages.next()
		expect(first.done).toBe(false)
		expect(new TextDecoder().decode(first.value![0]!.payload)).toBe('first')
		await reader.commit(first.value!)

		await sleep(3 * flushIntervalMs, undefined, { signal: tc.signal })
		writer.write(encode('after idle'))
		let second = await messages.next()
		expect(second.done).toBe(false)
		expect(new TextDecoder().decode(second.value![0]!.payload)).toBe('after idle')
		await reader.commit(second.value!)
	} finally {
		await messages.return?.()
	}
})

test(
	'batches concurrent per-message commits behind one server acknowledgment',
	{ timeout: 30_000 },
	async (tc) => {
		let count = 100
		await using writer = createTopicWriter(driver, {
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
			batchWindowMs: 1000,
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

test('assigns correct seqNos to messages written before initialization', async () => {
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	// Written before the stream is initialized — must be buffered, not dropped.
	writer.write(encode('Early 1'))
	writer.write(encode('Early 2'))

	let lastSeqNo = await writer.flush()
	expect(lastSeqNo).toBe(2n)

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let count = 0
	for await (let batch of reader.read({ limit: 10, batchWindowMs: 2000 })) {
		count += batch.length
		await reader.commit(batch)
		if (count >= 2) {
			break
		}
	}

	expect(count).toBe(2)
})

test(
	'continues the seqNo sequence for a new writer with the same producer',
	{ timeout: 15_000 },
	async ({ signal }) => {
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
			expect(await replacement.flush(signal)).toBe(lastAck + 2n)
			await replacement.close(signal)
		}

		await using reader = createTopicReader(driver, {
			topic: testTopicName,
			consumer: testConsumerName,
		})
		let received: Array<[bigint, string]> = []
		for await (let batch of reader.read({ limit: 4, batchWindowMs: 2000, signal })) {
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
	}
)

test('accepts 4096 metadata bytes and keeps writing after rejecting 4097', async (tc) => {
	await using writer = createTopicWriter(driver, {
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
	await using writer = createTopicWriter(driver, {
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
	for await (let batch of reader.read({ limit: 1, batchWindowMs: 3000, signal: tc.signal })) {
		received = new TextDecoder().decode(batch[0]!.payload)
		await reader.commit(batch)
		break
	}

	// Written compressed, transparently decompressed by the reader.
	expect(received).toBe(payload)
})

test('accepts strictly increasing manual seqNos', async (tc) => {
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	writer.write(encode('m10'), { seqNo: 10n })
	writer.write(encode('m20'), { seqNo: 20n })

	expect(await writer.flush(tc.signal)).toBe(20n)
})

test('flushes pending messages on graceful close', async (tc) => {
	let writer = createTopicWriter(driver, {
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
	for await (let batch of reader.read({ limit: 1, batchWindowMs: 2000, signal: tc.signal })) {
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
	await using writer = createTopicWriter(driver, {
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
	await using first = createTopicWriter(driver, {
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
	await using second = createTopicWriter(driver, {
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

test('writes many messages preserving order', async () => {
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	let total = 50
	for (let i = 0; i < total; i++) {
		writer.write(encode(`msg-${i}`))
	}
	expect(await writer.flush()).toBe(BigInt(total))

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	let received: string[] = []
	for await (let batch of reader.read({ limit: total, batchWindowMs: 3000 })) {
		for (let message of batch) {
			received.push(new TextDecoder().decode(message.payload))
		}
		await reader.commit(batch)
		if (received.length >= total) {
			break
		}
	}

	expect(received).toHaveLength(total)
	expect(received).toEqual(Array.from({ length: total }, (_, i) => `msg-${i}`))
})

test.for([1, 6])(
	'round-trips 48 MiB of RAW payload in %i messages at the buffer limit',
	async (count, tc) => {
		let totalBytes = 48 * 1024 * 1024
		let payload = new Uint8Array(totalBytes / count).fill(0x5a)
		let digest = createHash('sha256').update(payload).digest('hex')
		let metadataItems = { trace: new Uint8Array(256).fill(0x31) }
		await using writer = createTopicWriter(driver, {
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
			batchWindowMs: 100,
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
