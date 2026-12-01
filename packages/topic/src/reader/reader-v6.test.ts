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
