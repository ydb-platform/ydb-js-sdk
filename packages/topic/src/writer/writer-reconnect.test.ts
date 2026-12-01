import { expect, test } from 'vitest'
import { TopicWriter } from '@ydbjs/topic'
import { initResponse, makeFakeTopicDriver, writeResponse } from './writer.fixtures.js'

test('flush survives a stream replacement with the same sequence number', async () => {
	let peer = makeFakeTopicDriver()
	using writer = new TopicWriter(peer.driver, { topic: '/t', producer: 'p' })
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
})
