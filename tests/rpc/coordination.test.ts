import { getEventListeners } from 'node:events'

import { CoordinationClient } from '@ydbjs/coordination'
import { MessageSizeError, RpcError, Status, TransportError } from '@ydbjs/grpc'
import { afterEach, expect, test, vi } from 'vitest'

import {
	makeFakeDriver,
	sessionStartedResponse,
} from '../../packages/coordination/src/runtime/session-runtime.fixtures.ts'
import { overloadedError } from './grpc-status.ts'

afterEach(() => {
	vi.useRealTimers()
})

async function openPersistent(signal: AbortSignal, retryBackoff = 30) {
	let { driver, waitForNextStream } = makeFakeDriver()
	let sessions = new CoordinationClient(driver).openSession(
		'/test',
		{ recoveryWindow: 800, retryBackoff },
		signal
	)
	let iterator = sessions[Symbol.asyncIterator]()
	let first = iterator.next()

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))

	let result = await first

	if (result.done) {
		throw new Error('Expected the first session')
	}

	return { iterator, stream, session: result.value, waitForNextStream }
}

test.for([
	{ retryBackoff: 1500, retryAt: 4500 },
	{ retryBackoff: 500, retryAt: 4400 },
])(
	'a rejection after the start timeout preserves the later deadline at $retryAt ms',
	async ({ retryBackoff, retryAt }, tc) => {
		vi.useFakeTimers()

		let { driver, waitForNextStream } = makeFakeDriver()
		let client = new CoordinationClient(driver)

		let ready = client.createSession(
			'/test',
			{ startTimeout: 3000, retryBackoff, recoveryWindow: 1700 },
			tc.signal
		)

		let first = await waitForNextStream()
		await vi.advanceTimersByTimeAsync(3400)
		first.disconnect(overloadedError(1000))

		let attempts: number[] = []
		void waitForNextStream().then((next) => {
			attempts.push(performance.now())

			return next.respond(sessionStartedResponse(1n))
		})

		await vi.advanceTimersByTimeAsync(1300)
		using session = await ready

		expect(session.status).toBe('ready')
		expect(attempts).toEqual([retryAt])
	}
)

test.for([
	{ resume: 0, backoff: 30, retryAt: 1000 },
	{ resume: 900, backoff: 1400, retryAt: 1400 },
	{ resume: 1200, backoff: 30, retryAt: 1200 },
])(
	'openSession waits only the remaining delay when resumed at $resume ms',
	async ({ resume, backoff, retryAt }, tc) => {
		vi.useFakeTimers()

		let { iterator, stream, session, waitForNextStream } = await openPersistent(
			tc.signal,
			backoff
		)

		stream.disconnect(overloadedError(1000))

		let attempts: number[] = []
		void waitForNextStream().then((next) => {
			attempts.push(performance.now())

			return next.respond(sessionStartedResponse(2n))
		})

		await vi.advanceTimersByTimeAsync(resume)
		let replacement = iterator.next()
		await vi.advanceTimersByTimeAsync(retryAt - resume)

		expect(session.status).toBe('expired')
		expect(attempts).toEqual([retryAt])

		let next = await replacement

		if (next.done) {
			throw new Error('Expected a replacement')
		}

		using active = next.value

		expect(active.sessionId).toBe(2n)
	}
)

test('openSession cancellation releases the wait after expiry', async () => {
	vi.useFakeTimers()

	let controller = new AbortController()
	let { iterator, stream, session } = await openPersistent(controller.signal)

	stream.disconnect(overloadedError(1000))
	let next = iterator.next()
	await vi.advanceTimersByTimeAsync(800)

	expect(session.status).toBe('expired')

	controller.abort()

	await expect(next).resolves.toMatchObject({ done: true })
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
	expect(vi.getTimerCount()).toBe(0)
})

test('openSession stops when reconnecting would replay an oversized request', async (tc) => {
	let { iterator, stream, session } = await openPersistent(tc.signal)
	let pending = session.semaphore('test').create({ limit: 1 })
	let error = new MessageSizeError('request', 1024)

	stream.disconnect(error)

	await expect(pending).rejects.toBe(error)
	expect(session.signal.reason).toBe(error)
	await expect(iterator.next()).resolves.toMatchObject({ done: true })
})

test('the recovery window still expires while a retry awaits its session handshake', async (tc) => {
	vi.useFakeTimers()

	let { driver, waitForNextStream } = makeFakeDriver()
	let opening = new CoordinationClient(driver)
		.createSession('/test', { recoveryWindow: 1200 }, tc.signal)
		.catch((error: unknown) => error)

	let first = await waitForNextStream()
	let error = overloadedError(1000)

	// The rejection spends 200 ms reaching the session after the trailer arrives.
	await vi.advanceTimersByTimeAsync(200)
	first.disconnect(error)

	let opened: number[] = []
	void waitForNextStream().then(() => opened.push(performance.now()))

	await vi.advanceTimersByTimeAsync(1200)

	expect(opened).toEqual([1000])
	expect(await opening).toMatchObject({ name: 'SessionExpiredError' })
	expect(vi.getTimerCount()).toBe(0)
})

test.for([NaN, Infinity, 3_000_000_000])(
	'rejects retryBackoff %s before starting a session',
	async (retryBackoff, tc) => {
		let { driver } = makeFakeDriver()
		let client = new CoordinationClient(driver)
		let create = vi.spyOn(driver, 'createClient')

		await expect(client.createSession('/test', { retryBackoff }, tc.signal)).rejects.toThrow(
			RangeError
		)
		expect(create).not.toHaveBeenCalled()
	}
)

test('an HTTP/2 overload reset can reconnect the session', async (tc) => {
	vi.useFakeTimers()

	let { session, stream, waitForNextStream } = await openPersistent(tc.signal)
	using active = session

	stream.disconnect(new TransportError(Status.RESOURCE_EXHAUSTED, 'ENHANCE_YOUR_CALM'))
	await vi.advanceTimersByTimeAsync(30)

	let next = await waitForNextStream()
	next.respond(sessionStartedResponse(1n))
	await active.waitReady(tc.signal)

	expect(active.signal.aborted).toBe(false)
})

test('createSession reports a terminal gRPC rejection during the first handshake', async (tc) => {
	let { driver, waitForNextStream } = makeFakeDriver()
	let opening = new CoordinationClient(driver).createSession('/test', {}, tc.signal)

	let stream = await waitForNextStream()
	let error = new RpcError(
		Status.RESOURCE_EXHAUSTED,
		'SERVER: Sent message larger than max (1025 vs. 1024)'
	)

	stream.disconnect(error)

	await expect(opening).rejects.toBe(error)
})

test('async disposal completes during server-directed reconnect backoff', async (tc) => {
	vi.useFakeTimers()

	let { iterator, stream, session } = await openPersistent(tc.signal)

	stream.disconnect(overloadedError(1000))
	await vi.advanceTimersByTimeAsync(100)

	expect(session.status).toBe('reconnecting')

	{
		await using active = session

		expect(active.signal.aborted).toBe(false)
	}

	expect(session.status).toBe('closed')
	expect(vi.getTimerCount()).toBe(0)
	await expect(iterator.next()).resolves.toMatchObject({ done: true })
})
