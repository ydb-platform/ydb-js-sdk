import { once } from 'node:events'
import { expect, test } from 'vitest'

import { CoordinationClient } from '@ydbjs/coordination'
import { makeFakeDriver, sessionStartedResponse } from '../src/runtime/session-runtime.fixtures.ts'

test('openSession reopens a session that expired between iterations', async ({ signal }) => {
	let { driver, waitForNextStream } = makeFakeDriver()
	let client = new CoordinationClient(driver)
	let sessions = client.openSession('/test', { recoveryWindow: 20, retryBackoff: 10_000 }, signal)
	let iterator = sessions[Symbol.asyncIterator]()

	let first = iterator.next()
	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	let { value: session } = await first

	let expired = once(session.signal, 'abort', { signal })
	stream.disconnect()
	await expired
	expect(session.status).toBe('expired')

	let next = iterator.next()
	let replacementStream = await waitForNextStream()
	replacementStream.respond(sessionStartedResponse(2n))
	let { value: replacement } = await next
	try {
		expect(replacement.sessionId).toBe(2n)
	} finally {
		replacement.destroy()
		await iterator.return?.()
	}
})
