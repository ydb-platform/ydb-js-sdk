import { expect, test } from 'vitest'

import { createTopicWriter } from './index.js'
import { initResponse, makeFakeTopicDriver, writeResponse } from './writer.fixtures.js'

test('v6 returns provisional numbers before init and confirmed numbers from flush', async () => {
	let peer = makeFakeTopicDriver()
	await using writer = createTopicWriter(peer.driver, { topic: '/t', producer: 'p' })
	let stream = await peer.waitForNextStream()
	await stream.waitForInit()
	expect(await writer.flush()).toBeUndefined()
	expect(writer.write(Uint8Array.of(1))).toBe(1n)
	expect(writer.write(Uint8Array.of(2))).toBe(1n)
	let pending = writer.flush()
	expect(() => writer.write(Uint8Array.of(3))).toThrow(/flushing/)
	stream.respond(initResponse(10n))
	expect((await stream.waitForWrite()).messages.map((m) => m.seqNo)).toEqual([11n, 12n])
	stream.respond(writeResponse([{ seqNo: 11n }, { seqNo: 12n }]))
	await expect(pending).resolves.toBe(12n)
	expect(writer.write(Uint8Array.of(4), { seqNo: 30n })).toBe(30n)
	expect(() => writer.write(Uint8Array.of(5))).toThrow(/seqNo/i)
	let final = writer.flush()
	stream.respond(writeResponse([{ seqNo: 30n }]))
	await expect(final).resolves.toBe(30n)
})

test('custom v6 retry budget limits stream replacements and reports retry attempts', async () => {
	let peer = makeFakeTopicDriver()
	let attempts: number[] = []
	let stop: AbortSignal | undefined
	let writer = createTopicWriter(peer.driver, {
		topic: '/t',
		retryConfig(signal) {
			stop = signal
			return {
				budget: 2,
				retry: true,
				strategy: 0,
				onRetry: (ctx) => {
					attempts.push(ctx.attempt)
				},
			}
		},
	})
	try {
		writer.write(Uint8Array.of(1))
		let pending = writer.flush()
		let first = await peer.waitForNextStream()
		await first.waitForInit()
		first.fail(new Error('first disconnect'))
		let next = await peer.waitForNextStream()
		await next.waitForInit()
		next.fail(new Error('retry budget exhausted'))
		await expect(pending).rejects.toThrow('retry budget exhausted')
		expect(attempts).toEqual([1])
		expect(stop?.aborted).toBe(true)
	} finally {
		writer.destroy()
	}
})
