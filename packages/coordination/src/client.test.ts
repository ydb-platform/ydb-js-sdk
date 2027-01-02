import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'

import { CoordinationClient } from './client.ts'
import { makeFakeDriver, sessionStartedResponse } from './runtime/session-runtime.fixtures.ts'

test('reopens an expired session after the caller releases the yielded handle', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	let { driver, waitForNextStream } = makeFakeDriver()
	let client = new CoordinationClient(driver)
	let first = waitForNextStream()
	let seen: bigint[] = []

	let iterating = (async () => {
		for await (let session of client.openSession(
			'/test',
			{ retryBackoff: 1000, recoveryWindow: 20 },
			tc.signal
		)) {
			seen.push(session.sessionId!)

			if (seen.length === 1) {
				let stream = await first
				stream.disconnect()
				continue
			}

			session.destroy()
			break
		}
	})()

	let stream = await first
	stream.respond(sessionStartedResponse(1n))
	await setImmediate()

	expect(seen).toEqual([1n])

	// The pending next() must survive GC without an application reference to the session.
	globalThis.gc?.()
	await setImmediate()
	globalThis.gc?.()

	void waitForNextStream().then((next) => next.respond(sessionStartedResponse(2n)))
	await vi.advanceTimersByTimeAsync(20)

	expect(seen).toEqual([1n, 2n])

	await iterating
})

test('does not hang when the external signal is already aborted by the time the reopen check runs', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()
	let client = new CoordinationClient(driver)

	let ctrl = new AbortController()
	let firstStreamP = waitForNextStream()

	let iterating = (async () => {
		for await (let _ of client.openSession('/test', { startTimeout: 999_999 }, ctrl.signal)) {
			// Abort synchronously, before the generator resumes past `yield` —
			// this is the exact race that used to hang shouldOpenNextSession.
			ctrl.abort(new Error('caller cancelled synchronously'))
		}
	})()

	let stream = await firstStreamP
	stream.respond(sessionStartedResponse(1n))

	await expect(iterating).resolves.toBeUndefined()
}, 10_000)
