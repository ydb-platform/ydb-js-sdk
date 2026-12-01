import { expect, test } from 'vitest'
import { TopicWriter } from '@ydbjs/topic'
import { TopicWriter as LegacyWriter } from '@ydbjs/topic/writer2'
import { initResponse, makeFakeTopicDriver, writeResponse } from './writer.fixtures.js'

test('writer2 is the current constructor and flush survives a stream replacement', async () => {
	expect(LegacyWriter).toBe(TopicWriter)
	let peer = makeFakeTopicDriver()
	using writer = new LegacyWriter(peer.driver, { topic: '/t', producerId: 'p' })
	let stream = await peer.waitForNextStream()
	await stream.waitForInit()
	writer.write(Uint8Array.of(1))
	let pending = writer.flush()
	stream.respond(initResponse(40n))
	let first = await stream.waitForWrite()
	expect(first.messages.map((m) => m.seqNo)).toEqual([41n])
	stream.disconnect()
	let next = await peer.waitForNextStream()
	await next.waitForInit()
	next.respond(initResponse(40n))
	let replay = await next.waitForWrite()
	expect(replay.messages.map((m) => m.seqNo)).toEqual([41n])
	next.respond(writeResponse([{ seqNo: 41n, status: 'written' }]))
	await expect(pending).resolves.toBe(41n)
	expect(writer.stats).toMatchObject({
		lastSeqNo: 41n,
		inflightLength: 0,
		isSessionInitialized: true,
	})
})
