import { expect, test } from 'vitest'

import { createTopicReader } from './index.js'
import {
	commitOffsetResponse,
	initResponse,
	makeFakeTopicDriver,
	readResponse,
	startPartitionSession,
} from './reader.fixtures.js'

test('v6 limit applies to the whole iterator and the cursor reflects the requested offset', async ({
	signal,
}) => {
	let peer = makeFakeTopicDriver()
	using reader = createTopicReader(peer.driver, { topic: '/t', consumer: 'c' })
	let stream = await peer.waitForNextStream()
	await stream.waitForInit()
	stream.respond(initResponse())
	stream.respond(
		startPartitionSession({ partitionSessionId: 1n, partitionId: 0n, committedOffset: 3n })
	)
	await stream.waitForStartResponse()
	stream.respond(
		readResponse({
			partitionSessionId: 1n,
			messages: [5n, 6n].map((offset) => ({ offset, seqNo: offset, data: Uint8Array.of(1) })),
		})
	)
	let offsets: bigint[] = []
	for await (let batch of reader.read({ limit: 1, signal })) {
		let message = batch[0]!
		offsets.push(message.offset!)
		let session = message.partitionSession.deref()!
		expect(session.nextCommitStartOffset).toBe(3n)
		let commit = reader.commit(message)
		expect(session.nextCommitStartOffset).toBe(6n)
		expect((await stream.waitForCommit()).commitOffsets[0]?.offsets).toMatchObject([
			{ start: 3n, end: 6n },
		])
		stream.respond(commitOffsetResponse([{ partitionSessionId: 1n, committedOffset: 6n }]))
		await commit
	}
	expect(offsets).toEqual([5n])
	for await (let batch of reader.read({ limit: 1, signal })) {
		expect(batch.map((m) => m.offset)).toEqual([6n])
	}
})

test('v6 validates the whole-iterator limit before reading', () => {
	let peer = makeFakeTopicDriver()
	using reader = createTopicReader(peer.driver, { topic: '/t', consumer: 'c' })
	for (let limit of [-1, -Infinity, 1.5, NaN]) {
		expect(() => reader.read({ limit })).toThrow(RangeError)
	}
	for (let limit of [undefined, 0, Infinity, 1]) {
		expect(() => reader.read(limit === undefined ? {} : { limit })).not.toThrow()
	}
})

test('v6 commits from the partition cursor to the first supplied message and preserves later gaps', async ({
	signal,
}) => {
	let peer = makeFakeTopicDriver()
	using reader = createTopicReader(peer.driver, { topic: '/t', consumer: 'c' })
	let stream = await peer.waitForNextStream()
	await stream.waitForInit()
	stream.respond(initResponse())
	stream.respond(startPartitionSession({ partitionSessionId: 1n, partitionId: 0n }))
	await stream.waitForStartResponse()
	stream.respond(
		readResponse({
			partitionSessionId: 1n,
			messages: [0n, 1n, 2n, 3n, 4n].map((offset) => ({
				offset,
				seqNo: offset + 1n,
				data: Uint8Array.of(42),
			})),
		})
	)
	let messages = []
	for await (let batch of reader.read({ limit: 5, signal })) messages.push(...batch)

	let first = reader.commit(messages[1]!)
	let sparse = reader.commit([messages[2]!, messages[4]!])
	let submitted = await stream.waitForCommit()
	let fillGap = reader.commit(messages[3]!)
	stream.respond(commitOffsetResponse([{ partitionSessionId: 1n, committedOffset: 5n }]))
	await Promise.all([first, sparse, fillGap])
	expect(submitted.commitOffsets).toMatchObject([
		{
			partitionSessionId: 1n,
			offsets: [
				{ start: 0n, end: 3n },
				{ start: 4n, end: 5n },
			],
		},
	])
})
