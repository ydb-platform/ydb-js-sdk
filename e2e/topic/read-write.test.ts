import { randomUUID } from 'node:crypto'
import {
	CreateTopicRequestSchema,
	DropTopicRequestSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { afterEach, assert, beforeEach, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { linkSignals } from '@ydbjs/abortable'
import { createTopicReader } from '@ydbjs/topic/reader'
import { createTopicWriter } from '@ydbjs/topic/writer'
import { create } from '@bufbuild/protobuf'

// #region setup
declare module 'vitest' {
	export interface ProvidedContext {
		connectionString: string
	}
}

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})

await driver.ready()

let topicService = driver.createClient(TopicServiceDefinition)

let testTopicName: string
let testProducerName: string
let testConsumerName: string

beforeEach(async () => {
	let id = randomUUID()
	testTopicName = `topic-e2e-stream-${id}`
	testProducerName = `producer-${id}`
	testConsumerName = `consumer-${id}`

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
// #endregion

test('writes and reads messages from a topic', async (tc) => {
	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
	})

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
	})

	writer.write(Buffer.from('Hello, world!', 'utf-8'))
	await writer.flush()

	for await (let batch of reader.read({ signal: tc.signal })) {
		assert.equal(batch.length, 1, 'Expected one message in batch')
		assert.equal(Buffer.from(batch[0]!.payload).toString('utf-8'), 'Hello, world!')
		await reader.commit(batch)
		break
	}
})

// oxlint-disable-next-line expect-expect
test('writes and reads concurrently', { timeout: 60_000 }, async (tc) => {
	let BATCH_SIZE = 1024
	let MESSAGE_SIZE = 16 * 1024
	let TOTAL_BATCHES = 16
	let TOTAL_TRAFFIC = TOTAL_BATCHES * BATCH_SIZE * MESSAGE_SIZE

	await using writer = createTopicWriter(driver, {
		topic: testTopicName,
		producer: testProducerName,
		maxBufferBytes: BigInt(TOTAL_TRAFFIC) + 16n * 1024n * 1024n,
		maxInflightCount: TOTAL_BATCHES * BATCH_SIZE,
	})

	await using reader = createTopicReader(driver, {
		topic: testTopicName,
		consumer: testConsumerName,
		maxBufferBytes: BigInt(TOTAL_TRAFFIC),
	})

	let wb = 0
	let rb = 0
	let ctrl = new AbortController()
	using combined = linkSignals(tc.signal, ctrl.signal, AbortSignal.timeout(25_000))
	let signal = combined.signal

	let write = async () => {
		for (let batch = 0; batch < TOTAL_BATCHES; batch++) {
			signal.throwIfAborted()
			for (let i = 0; i < BATCH_SIZE; i++) {
				writer.write(Buffer.alloc(MESSAGE_SIZE))
			}
			wb += MESSAGE_SIZE * BATCH_SIZE
		}
		await writer.flush(signal)
	}
	let read = async () => {
		let commits: Promise<void>[] = []
		for await (let batch of reader.read({ signal })) {
			// Several batches may be awaiting acknowledgment while the next batch is read.
			commits.push(reader.commit(batch).catch((error: unknown) => ctrl.abort(error)))
			for (let message of batch) rb += message.payload.byteLength
			if (rb >= TOTAL_TRAFFIC) break
		}
		await Promise.all(commits)
		signal.throwIfAborted()
		assert.equal(rb, TOTAL_TRAFFIC)
	}

	let stop = () => {
		reader.destroy()
		writer.destroy()
	}
	let start = Date.now()
	signal.addEventListener('abort', stop, { once: true })
	try {
		await Promise.all([write(), read()])
		await writer.close(signal)
		await reader.close()
		signal.throwIfAborted()
	} catch (error) {
		ctrl.abort(error)
		throw signal.reason
	} finally {
		signal.removeEventListener('abort', stop)
	}

	console.log(`wrote ${wb} bytes and read ${rb} bytes in ${Date.now() - start} ms.`)
})
