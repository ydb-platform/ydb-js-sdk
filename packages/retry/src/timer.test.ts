import { expect, test, vi } from 'vitest'

import { RetryTimer } from './timer.ts'

test('rejects a deadline that cannot be reached', () => {
	expect(() => new RetryTimer(Infinity, vi.fn())).toThrow(RangeError)
})

test('an elapsed deadline completes without scheduling another timeout', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	await RetryTimer.waitUntil(performance.now(), tc.signal)

	expect(vi.getTimerCount()).toBe(0)
})

test('disposing after an early wake cancels the replacement timeout', async (tc) => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	using clock = vi.spyOn(performance, 'now').mockReturnValue(0)
	let retry = vi.fn()

	{
		using timer = new RetryTimer(50, retry, { ref: false })

		clock.mockReturnValue(49.9)
		await vi.advanceTimersByTimeAsync(50)

		expect(timer.retryAt).toBe(50)
		expect(vi.getTimerCount()).toBe(1)
	}

	expect(vi.getTimerCount()).toBe(0)
	expect(retry).not.toHaveBeenCalled()
})

test('an elapsed callback deadline still schedules an asynchronous retry without a negative timeout', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	using schedule = vi.spyOn(globalThis, 'setTimeout')
	let retry = vi.fn()

	using timer = new RetryTimer(performance.now() - 25, retry)
	void timer

	expect(retry).not.toHaveBeenCalled()
	expect(schedule.mock.calls[0]![1]).toBe(0)

	await vi.advanceTimersByTimeAsync(1)

	expect(retry).toHaveBeenCalledOnce()
})
