import { getEventListeners } from 'node:events'
import { attachRpcRetryInfo } from '@ydbjs/error'
import { ClientError, Status } from 'nice-grpc'
import { afterEach, expect, test, vi } from 'vitest'

import { CoordinationClient } from '../client.ts'
import { createRuntime } from './session-runtime.ts'
import { CoordinationSession } from '../session.ts'
import {
	makeFakeDriver,
	sessionStartedResponse,
	sessionStoppedResponse,
	settle,
	waitForStatus,
} from './session-runtime.fixtures.ts'

// Ensure fake timers are never leaked across tests.
afterEach(() => {
	vi.useRealTimers()
})

// ── stream retry decisions ─────────────────────────────────────────────────────

function overloaded() {
	let error = new ClientError('/Session', Status.RESOURCE_EXHAUSTED, 'busy')
	// google.rpc.Status containing a one-second RetryInfo and YDB issue 2006.
	attachRpcRetryInfo(
		error,
		Buffer.from(
			'CAgaMAoodHlwZS5nb29nbGVhcGlzLmNvbS9nb29nbGUucnBjLlJldHJ5SW5mbxIECgIIARoxCip0eXBlLmdvb2dsZWFwaXMuY29tL1lkYi5Jc3N1ZS5Jc3N1ZU1lc3NhZ2USAyDWDw==',
			'base64'
		)
	)
	return error
}

test.for([
	{ phase: 'connecting', retryBackoff: 30, delay: 1000 },
	{ phase: 'ready', retryBackoff: 30, delay: 1000 },
	{ phase: 'reconnecting', retryBackoff: 30, delay: 1000 },
	{ phase: 'ready', retryBackoff: 1500, delay: 1500 },
])(
	'session reconnect honors RetryInfo during $phase with backoff=$retryBackoff',
	async ({ phase, retryBackoff, delay }) => {
		vi.useFakeTimers()
		let { driver, waitForNextStream } = makeFakeDriver()
		using session = new CoordinationSession(driver, { path: '/test', retryBackoff })
		let stream = await waitForNextStream()
		if (phase === 'ready') {
			stream.respond(sessionStartedResponse(1n))
			await session.waitReady()
		} else if (phase === 'reconnecting') {
			await vi.advanceTimersByTimeAsync(3000) // Trigger the start timeout.
		}
		await settle()
		expect(session.status).toBe(phase)
		stream.disconnect(overloaded())
		await vi.advanceTimersByTimeAsync(delay - 1)
		expect(session.status).toBe('reconnecting')
		await vi.advanceTimersByTimeAsync(1)
		expect(session.status).toBe('connecting')
		// A subsequent disconnect without details must not reuse the old hint.
		let next = await waitForNextStream()
		next.disconnect(new ClientError('/Session', Status.RESOURCE_EXHAUSTED, 'busy'))
		await vi.advanceTimersByTimeAsync(retryBackoff)
		expect(session.status).toBe('connecting')
	}
)

test.for([800, 1200])(
	'RetryInfo keeps the original %i ms recovery window',
	async (recoveryWindow) => {
		vi.useFakeTimers()
		let { driver, waitForNextStream } = makeFakeDriver()
		using session = new CoordinationSession(driver, { path: '/test', recoveryWindow })
		let stream = await waitForNextStream()
		stream.disconnect(overloaded())
		await vi.advanceTimersByTimeAsync(recoveryWindow - 1)
		expect(session.signal.aborted).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(session.status).toBe('expired')
		expect(vi.getTimerCount()).toBe(0)
	}
)

async function interruptedSession(retryBackoff = 30) {
	vi.useFakeTimers()
	let { driver, waitForNextStream } = makeFakeDriver()
	let controller = new AbortController()
	let client = new CoordinationClient(driver)
	let options = { recoveryWindow: 800, retryBackoff }
	let sessions = client.openSession('/test', options, controller.signal)[Symbol.asyncIterator]()
	let first = sessions.next()
	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	let previous = await first
	if (previous.done) throw new Error('Expected a session')

	let opened: number[] = []
	let start = performance.now()
	void waitForNextStream().then((next) => {
		opened.push(performance.now() - start)
		return next.respond(sessionStartedResponse(2n))
	})
	stream.disconnect(overloaded())
	return { sessions, previous: previous.value, controller, opened }
}

test.for([
	{ resumeAt: 0, retryBackoff: 30, expected: 1000 },
	{ resumeAt: 900, retryBackoff: 30, expected: 1000 },
	{ resumeAt: 1200, retryBackoff: 30, expected: 1200 },
	{ resumeAt: 0, retryBackoff: 1400, expected: 1400 },
])(
	'openSession respects RetryInfo and $retryBackoff ms backoff when next() runs at $resumeAt ms',
	async ({ resumeAt, retryBackoff, expected }) => {
		let { sessions, opened, controller } = await interruptedSession(retryBackoff)
		await vi.advanceTimersByTimeAsync(resumeAt)
		let next = sessions.next()
		await vi.advanceTimersByTimeAsync(expected - resumeAt)
		expect(opened).toEqual([expected])
		let replacement = await next
		if (replacement.done) throw new Error('Expected a replacement session')
		replacement.value.destroy()
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
	}
)

test('openSession can be cancelled after expiry while waiting for RetryInfo', async () => {
	let { sessions, previous, controller, opened } = await interruptedSession()
	let next = sessions.next()
	await vi.advanceTimersByTimeAsync(799)
	expect(previous.status).toBe('reconnecting')
	await vi.advanceTimersByTimeAsync(1)
	expect(previous.status).toBe('expired')
	await vi.advanceTimersByTimeAsync(100)
	controller.abort()
	await expect(next).resolves.toMatchObject({ done: true })
	expect(opened).toEqual([])
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
	expect(vi.getTimerCount()).toBe(0)
})

test.for([
	{ details: 'Received message larger than max (1025 vs. 1024)', retryBackoff: 30 },
	{ details: 'Attempted to send message with a size larger than 1024', retryBackoff: 30 },
	{ details: 'busy', retryBackoff: 3_000_000_000 },
])('session stops on $details with backoff=$retryBackoff', async ({ details, retryBackoff }) => {
	vi.useFakeTimers()
	let { driver, waitForNextStream } = makeFakeDriver()
	using session = new CoordinationSession(driver, { path: '/test', retryBackoff })
	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await session.waitReady()
	let pending = session
		.semaphore('test')
		.create({ limit: 1 })
		.catch((cause: unknown) => cause)
	await settle()
	let error =
		details === 'busy'
			? overloaded()
			: new ClientError('/Session', Status.RESOURCE_EXHAUSTED, details)
	stream.disconnect(error)
	await settle()
	expect(session.status).toBe('closed')
	expect(session.signal.reason).toBe(error)
	expect(await pending).toBe(error)
	expect(vi.getTimerCount()).toBe(0)
})

// ── waitReady and sessionId ────────────────────────────────────────────────────

test('waitReady resolves after first sessionStarted', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	let stream = await waitForNextStream()

	stream.respond(sessionStartedResponse(1n))
	await settle()

	await expect(runtime.transport.waitReady()).resolves.toBeUndefined()
	expect(runtime.status).toBe('ready')
	expect(runtime.sessionId).toBe(1n)

	runtime.destroy()
	await waitForStatus(runtime, 'closed')
})

test('sessionId is null before ready and populated after', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	expect(runtime.sessionId).toBeNull()

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(42n))
	await settle()

	expect(runtime.sessionId).toBe(42n)

	runtime.destroy()
	await waitForStatus(runtime, 'closed')
})

test('waitReady blocks during reconnect after first ready', async () => {
	// Use real timers with a very short retryBackoff so the test stays fast
	// without requiring fake-timer control (which complicates promise settling).
	let { driver, waitForNextStream } = makeFakeDriver()

	// Pre-register both stream slots before the runtime starts so we never race
	// against the retry timer firing.
	let firstStreamP = waitForNextStream()
	let secondStreamP = waitForNextStream()

	let runtime = createRuntime(driver, {
		path: '/test',
		startTimeout: 999_999,
		retryBackoff: 5,
		recoveryWindow: 999_999,
	})

	// Bring the session to ready on the first stream.
	let firstStream = await firstStreamP
	firstStream.respond(sessionStartedResponse(1n))
	await waitForStatus(runtime, 'ready')
	expect(runtime.status).toBe('ready')

	// Drop the transport — runtime should move to reconnecting.
	firstStream.disconnect()
	await waitForStatus(runtime, 'reconnecting')
	expect(runtime.status).toBe('reconnecting')

	// waitReady must block now; the old (resolved) readyDeferred should have been
	// replaced with a fresh unresolved one when schedule_retry_backoff ran.
	let resolved = false
	let waitPromise = runtime.transport.waitReady().then(() => (resolved = true))

	await settle()
	expect(resolved).toBe(false)

	// Wait for the retry backoff (5 ms) to fire and open the second stream.
	let secondStream = await secondStreamP
	secondStream.respond(sessionStartedResponse(1n))
	await waitForStatus(runtime, 'ready')

	// waitReady must have unblocked by now.
	await waitPromise
	expect(resolved).toBe(true)
	expect(runtime.status).toBe('ready')

	runtime.destroy()
	await waitForStatus(runtime, 'closed')
}, 10_000)

test('waitReady rejects when outer signal aborts before first ready', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let ctrl = new AbortController()
	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 }, ctrl.signal)

	// Stream opens but never sends sessionStarted.
	await waitForNextStream()
	await settle()

	// Start waiting for ready, then abort the outer signal.
	let waitPromise = runtime.transport.waitReady()
	ctrl.abort(new Error('cancelled by caller'))

	// The session should close and waitReady should reject.
	await expect(waitPromise).rejects.toBeDefined()
	await waitForStatus(runtime, 'closed')
})

test('waitReady with per-call signal rejects without terminating the session', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	// Stream opens but never sends sessionStarted.
	await waitForNextStream()
	await settle()

	// Abort only the per-call signal, not the session-level signal.
	let callCtrl = new AbortController()
	let waitPromise = runtime.transport.waitReady(callCtrl.signal)

	callCtrl.abort(new Error('per-call timeout'))
	await expect(waitPromise).rejects.toBeDefined()
	await settle()
	// The session itself is still alive — only the per-call signal was cancelled.
	expect(runtime.status).toBe('connecting')

	runtime.destroy()
	await waitForStatus(runtime, 'closed')
})

test('waitReady rejects after destroy()', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	await waitForNextStream()
	await settle()

	runtime.destroy(new Error('torn down'))
	await waitForStatus(runtime, 'closed')

	await expect(runtime.transport.waitReady()).rejects.toBeDefined()
})

// ── destroy() and close() ─────────────────────────────────────────────────────

test('destroy() transitions to closed from ready', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	expect(runtime.status).toBe('ready')

	runtime.destroy()
	await waitForStatus(runtime, 'closed')

	expect(runtime.status).toBe('closed')
})

test('destroy() transitions to closed from connecting', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	// Stream opened but no sessionStarted yet.
	await waitForNextStream()
	await settle()

	expect(runtime.status).toBe('connecting')

	runtime.destroy()
	await waitForStatus(runtime, 'closed')

	expect(runtime.status).toBe('closed')
})

test('destroy() is idempotent across multiple calls', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	// Multiple destroy calls must not throw or corrupt state.
	runtime.destroy()
	runtime.destroy(new Error('again'))
	runtime.destroy()
	await waitForStatus(runtime, 'closed')

	expect(runtime.status).toBe('closed')
})

test('close() waits for sessionStopped before resolving', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	expect(runtime.status).toBe('ready')

	let closed = false
	let closePromise = runtime.close().then(() => (closed = true))

	// FSM moves to closing; close() must still be pending until sessionStopped.
	await waitForStatus(runtime, 'closing')
	expect(closed).toBe(false)

	// Server acknowledges the graceful stop.
	stream.respond(sessionStoppedResponse())
	await waitForStatus(runtime, 'closed')

	await closePromise
	expect(closed).toBe(true)
})

test('close() resolves via disconnect when server drops stream instead of sending stopped', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	let closePromise = runtime.close()
	await waitForStatus(runtime, 'closing')

	// Server drops the connection instead of sending sessionStopped.
	stream.disconnect()
	await waitForStatus(runtime, 'closed')

	await closePromise
	expect(runtime.status).toBe('closed')
})

test('close() is idempotent when called multiple times', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	// Start two concurrent close() calls.
	let p1 = runtime.close()
	let p2 = runtime.close()

	await waitForStatus(runtime, 'closing')
	stream.respond(sessionStoppedResponse())
	await waitForStatus(runtime, 'closed')

	// Both promises should resolve without throwing.
	await expect(p1).resolves.toBeUndefined()
	await expect(p2).resolves.toBeUndefined()
})

// ── external and session signals ──────────────────────────────────────────────

test('external signal destroys session through FSM when aborted after ready', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let ctrl = new AbortController()
	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 }, ctrl.signal)

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	expect(runtime.status).toBe('ready')

	// Outer signal abort dispatches session.destroy — must end in closed, not expired.
	ctrl.abort(new Error('outer shutdown'))
	await waitForStatus(runtime, 'closed')

	expect(runtime.status).toBe('closed')
})

test('external signal already aborted at creation destroys session immediately', async () => {
	let { driver } = makeFakeDriver()

	let ctrl = new AbortController()
	ctrl.abort(new Error('pre-aborted'))

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 }, ctrl.signal)
	await waitForStatus(runtime, 'closed')

	expect(runtime.status).toBe('closed')
})

test('session signal aborts when session is destroyed', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })

	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	expect(runtime.signal.aborted).toBe(false)

	runtime.destroy()
	await waitForStatus(runtime, 'closed')

	expect(runtime.signal.aborted).toBe(true)
})

test('session signal aborts when recovery window expires', async () => {
	// Use real timers with short durations so the test stays fast.
	let { driver, waitForNextStream } = makeFakeDriver()

	let firstStreamP = waitForNextStream()

	let runtime = createRuntime(driver, {
		path: '/test',
		startTimeout: 999_999,
		retryBackoff: 999_999,
		recoveryWindow: 20,
	})

	let firstStream = await firstStreamP
	firstStream.respond(sessionStartedResponse(1n))
	await waitForStatus(runtime, 'ready')

	expect(runtime.status).toBe('ready')
	expect(runtime.signal.aborted).toBe(false)

	// Disconnect — starts recovery window timer (20 ms real time).
	firstStream.disconnect()
	await waitForStatus(runtime, 'reconnecting')
	expect(runtime.status).toBe('reconnecting')

	// Wait for the recovery window to elapse and the session to expire.
	await waitForStatus(runtime, 'expired', 2000)

	expect(runtime.status).toBe('expired')
	expect(runtime.signal.aborted).toBe(true)
}, 10_000)

test('session signal does NOT abort on transport reconnect', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, {
		path: '/test',
		startTimeout: 999_999,
		retryBackoff: 0,
		recoveryWindow: 999_999,
	})

	let stream1 = await waitForNextStream()
	stream1.respond(sessionStartedResponse(1n))
	await waitForStatus(runtime, 'ready')

	expect(runtime.signal.aborted).toBe(false)

	// Disconnect — transport reconnects, but session stays alive.
	stream1.disconnect()
	await waitForStatus(runtime, 'reconnecting')

	// Session signal must still be alive during reconnect.
	expect(runtime.signal.aborted).toBe(false)

	// Reconnect succeeds.
	let stream2 = await waitForNextStream()
	stream2.respond(sessionStartedResponse(1n))
	await waitForStatus(runtime, 'ready')

	// Signal still alive after reconnect.
	expect(runtime.signal.aborted).toBe(false)

	runtime.destroy()
	await waitForStatus(runtime, 'closed')
})

test('session signal carries the finalize reason', async () => {
	let { driver, waitForNextStream } = makeFakeDriver()

	let runtime = createRuntime(driver, { path: '/test', startTimeout: 999_999 })
	let stream = await waitForNextStream()
	stream.respond(sessionStartedResponse(1n))
	await settle()

	let destroyReason = new Error('test reason')
	runtime.destroy(destroyReason)
	await waitForStatus(runtime, 'closed')

	expect(runtime.signal.aborted).toBe(true)
	expect(runtime.signal.reason).toBe(destroyReason)
})

// A destroy during the initial effect drain must not wait for another microtask.
test('destroy clears timers and aborts before returning during startup', async () => {
	vi.useFakeTimers()
	let { driver } = makeFakeDriver()
	let runtime = createRuntime(driver, { path: '/test' })
	let reason = new Error('stop immediately')

	runtime.destroy(reason)

	expect(runtime.status).toBe('closed')
	expect(runtime.signal.aborted).toBe(true)
	expect(runtime.signal.reason).toBe(reason)
	await settle()
	expect(vi.getTimerCount()).toBe(0)
})

test('destroy removes its listener from the external signal', async () => {
	let { driver } = makeFakeDriver()
	let controller = new AbortController()
	let removeListener = vi.spyOn(controller.signal, 'removeEventListener')
	let runtime = createRuntime(driver, { path: '/test' }, controller.signal)

	runtime.destroy()
	await settle()

	expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
})

test('destroy drops queued watch notifications and refuses new watches', async () => {
	let { driver } = makeFakeDriver()
	let runtime = createRuntime(driver, { path: '/test' })
	let subscription = runtime.transport.watch('semaphore')
	subscription.queue.push({ dataChanged: true, ownersChanged: false })
	let reason = new Error('stop watching')

	runtime.destroy(reason)
	await settle()

	expect(subscription.queue.size).toBe(0)
	expect(subscription.queue.isDestroyed).toBe(true)
	expect(() => runtime.transport.watch('semaphore')).toThrow(reason)
})

test('using disposes a session before the startup effects can continue', async () => {
	vi.useFakeTimers()
	let { driver } = makeFakeDriver()
	let signal: AbortSignal
	{
		using session = new CoordinationSession(driver, { path: '/test' })
		signal = session.signal
	}

	expect(signal.aborted).toBe(true)
	await settle()
	expect(vi.getTimerCount()).toBe(0)
})
