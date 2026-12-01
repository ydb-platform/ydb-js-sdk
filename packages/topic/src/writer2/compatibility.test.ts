import { expect, test } from 'vitest'
import { TopicWriter } from '@ydbjs/topic'
import { TopicWriter as LegacyWriter } from '@ydbjs/topic/writer2'
import { initResponse, makeFakeTopicDriver, writeResponse } from '../writer/writer.fixtures.js'

test('the v6 writer2 alias accepts producerId and exposes admission statistics', async () => {
	expect(LegacyWriter).toBe(TopicWriter)
	let peer = makeFakeTopicDriver()
	using writer = new LegacyWriter(peer.driver, { topic: '/t', producerId: 'p' })
	let stream = await peer.waitForNextStream()
	expect((await stream.waitForInit()).producerId).toBe('p')
	writer.write(Uint8Array.of(1))
	let pending = writer.flush()
	stream.respond(initResponse(40n))
	await stream.waitForWrite()
	stream.respond(writeResponse([{ seqNo: 41n, status: 'written' }]))
	await expect(pending).resolves.toBe(41n)
	expect(writer.stats).toMatchObject({
		lastSeqNo: 41n,
		inflightLength: 0,
		isSessionInitialized: true,
	})
})
