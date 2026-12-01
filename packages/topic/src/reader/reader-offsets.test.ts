import { expect, test } from 'vitest'

import { createTopicReader, createTopicTxReader } from '@ydbjs/topic/reader'
import {
	type FakeReadStream,
	commitOffsetResponse,
	initResponse,
	makeFakeTopicDriver,
	makeFakeTx,
	readResponse,
	startPartitionSession,
} from './reader.fixtures.js'

async function assign(stream: FakeReadStream, id: bigint, committedOffset: bigint) {
	await stream.waitForInit()
	stream.respond(initResponse())
	stream.respond(
		startPartitionSession({
			partitionSessionId: id,
			partitionId: 0n,
			path: '/t',
			committedOffset,
		})
	)
	return stream.waitForStartResponse()
}

function deliver(stream: FakeReadStream, id: bigint, offset: bigint) {
	stream.respond(
		readResponse({
			partitionSessionId: id,
			messages: [{ offset, seqNo: offset + 1n, data: Uint8Array.of(42) }],
		})
	)
}

test('replays a pending commit on the replacement grant and waits for its watermark', async ({
	signal,
}) => {
	let peer = makeFakeTopicDriver()
	using reader = createTopicReader(peer.driver, { topic: '/t', consumer: 'c' })
	let first = await peer.waitForNextStream()
	await assign(first, 1n, 2n)
	deliver(first, 1n, 5n)
	let messages = reader.read({ limit: 1, signal })[Symbol.asyncIterator]()
	let batch = await messages.next()
	expect(batch.done).toBe(false)
	await messages.return?.()
	let pending = reader.commit(batch.value)
	let original = await first.waitForCommit()
	expect(original.commitOffsets).toMatchObject([
		{ partitionSessionId: 1n, offsets: [{ start: 2n, end: 6n }] },
	])
	first.disconnect()
	let next = await peer.waitForNextStream()
	await assign(next, 7n, 4n)
	expect((await next.waitForCommit()).commitOffsets).toMatchObject([
		{ partitionSessionId: 7n, offsets: [{ start: 4n, end: 6n }] },
	])
	next.respond(commitOffsetResponse([{ partitionSessionId: 7n, committedOffset: 6n }]))
	await pending
})

test('a forward seek across a reconnect cannot stage undelivered transaction offsets', async ({
	signal,
}) => {
	let peer = makeFakeTopicDriver()
	let tx = makeFakeTx()
	let reader = createTopicTxReader(tx.tx, peer.driver, {
		topic: '/t',
		consumer: 'c',
		async onPartitionSessionStart(session) {
			if (session.partitionSessionId === 8n) return { readOffset: 3n }
		},
	})
	try {
		let first = await peer.waitForNextStream()
		await assign(first, 2n, 0n)
		deliver(first, 2n, 0n)
		for await (let batch of reader.read({ limit: 1, signal })) {
			expect(batch.map((m) => m.offset)).toEqual([0n])
			break
		}
		first.disconnect()
		let next = await peer.waitForNextStream()
		expect((await assign(next, 8n, 0n)).readOffset).toBe(3n)
		deliver(next, 8n, 3n)
		for await (let batch of reader.read({ limit: 1, signal })) {
			expect(batch.map((m) => m.offset)).toEqual([3n])
			break
		}
		await expect(Promise.resolve(tx.commit(signal))).rejects.toThrow('non-contiguous offsets')
		expect(peer.txOffsetRequests).toHaveLength(0)
	} finally {
		reader.destroy()
	}
})
