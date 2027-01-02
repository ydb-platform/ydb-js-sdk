import { StatusIds_StatusCode as YdbStatus } from '@ydbjs/api/operation'
import { CommitError, YDBError } from '@ydbjs/error'
import { RpcError, Status } from '@ydbjs/grpc'
import { afterEach, expect, test, vi } from 'vitest'

import { overloadedError } from '../../../tests/rpc/grpc-status.ts'
import { defaultRetryConfig, defaultStreamRetryConfig, retry } from './index.ts'

afterEach(() => {
	vi.useRealTimers()
})

test.for([
	{ sample: 0, expected: 300 },
	{ sample: 0.5, expected: 450 },
	{ sample: 0.999, expected: 599 },
])(
	'a slow overload without a hint still backs off for $expected ms',
	async ({ sample, expected }, tc) => {
		vi.useFakeTimers()
		using random = vi.spyOn(Math, 'random').mockReturnValue(sample)
		let starts: number[] = []

		let result = retry({ ...defaultRetryConfig, signal: tc.signal, budget: 2 }, async () => {
			starts.push(performance.now())

			if (starts.length === 1) {
				await new Promise((resolve) => setTimeout(resolve, 2100))

				throw new RpcError(Status.RESOURCE_EXHAUSTED, 'busy')
			}

			return 'ok'
		})

		await vi.runAllTimersAsync()

		expect(await result).toBe('ok')
		expect(starts).toEqual([0, 2100 + expected])
		expect(random).toHaveBeenCalledOnce()
	}
)

test('applies jitter above the server minimum and counts time spent on cleanup', async (tc) => {
	vi.useFakeTimers()
	using random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
	let starts: number[] = []

	let result = retry({ signal: tc.signal, budget: 2 }, async () => {
		starts.push(performance.now())

		if (starts.length === 1) {
			let error = overloadedError(1000)

			await new Promise((resolve) => setTimeout(resolve, 200))

			throw error
		}
	})

	await vi.runAllTimersAsync()
	await result

	expect(starts).toEqual([0, 1150])
	expect(random).toHaveBeenCalledOnce()
})

test('attempts share the budget but only matching failures increase backoff', async (tc) => {
	vi.useFakeTimers()
	using random = vi.spyOn(Math, 'random').mockReturnValue(0)

	let failures = [
		new RpcError(Status.ABORTED, 'aborted'),
		new YDBError(YdbStatus.BAD_SESSION, []),
		new RpcError(Status.UNAVAILABLE, 'unavailable'),
		new CommitError('busy', new YDBError(YdbStatus.OVERLOADED, [])),
		new RpcError(Status.RESOURCE_EXHAUSTED, 'busy'),
		new RpcError(Status.UNAVAILABLE, 'unavailable'),
		new YDBError(YdbStatus.OVERLOADED, []),
	]
	let attempts: number[] = []
	let starts: number[] = []

	let result = retry(
		{
			signal: tc.signal,
			idempotent: true,
			budget: failures.length + 1,
			onRetry: ({ attempt }) => attempts.push(attempt),
		},
		() => {
			let error = failures[starts.length]
			starts.push(performance.now())

			if (error) {
				throw error
			}
		}
	)

	await vi.runAllTimersAsync()
	await result

	expect(starts).toEqual([0, 0, 10, 20, 320, 920, 940, 2140])
	expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7])
	expect(random).toHaveBeenCalledTimes(6)
})

test('cancellation interrupts a run of synchronous transaction aborts', async () => {
	vi.useFakeTimers()
	let caller = new AbortController()
	let reason = new Error('cancelled')
	let failure = new RpcError(Status.ABORTED, 'aborted')

	let operation = vi.fn(() => {
		throw failure
	})

	setTimeout(() => caller.abort(reason), 5)

	let result = retry({ signal: caller.signal, budget: 8 }, operation).catch(
		(error: unknown) => error
	)

	await vi.advanceTimersByTimeAsync(5)

	expect(await result).toBe(reason)
	expect(operation).toHaveBeenCalledTimes(2)
	expect(vi.getTimerCount()).toBe(0)
})

test('releases the failed attempt before waiting and cancels the outstanding timer', async () => {
	vi.useFakeTimers()
	let caller = new AbortController()
	let reason = new Error('cancelled')
	let previous: AbortSignal | undefined

	let pending = retry({ signal: caller.signal, budget: 2 }, (signal) => {
		previous = signal

		throw overloadedError(1000)
	}).catch((error: unknown) => error)

	await vi.advanceTimersByTimeAsync(1)

	expect(previous?.aborted).toBe(true)
	expect(vi.getTimerCount()).toBe(1)

	caller.abort(reason)

	expect(await pending).toBe(reason)
	expect(vi.getTimerCount()).toBe(0)
})

test('custom strategies keep their config, attempt numbering and start-to-start interval', async (tc) => {
	vi.useFakeTimers()
	let starts: number[] = []
	let decisions: number[] = []

	let result = retry(
		{
			signal: tc.signal,
			budget: 3,
			strategy(ctx, config) {
				expect(this).toBe(config)

				decisions.push(ctx.attempt)

				return 200
			},
		},
		async () => {
			starts.push(performance.now())

			if (starts.length === 1) {
				await new Promise((resolve) => setTimeout(resolve, 120))

				throw overloadedError(10)
			}

			if (starts.length === 2) {
				throw overloadedError(500)
			}
		}
	)

	await vi.runAllTimersAsync()
	await result

	expect(starts).toEqual([0, 200, 700])
	expect(decisions).toEqual([1, 2])
})

test.for([
	{ minimum: 59_990, expected: 59_995 },
	{ minimum: 90_000, expected: 90_000 },
	{ minimum: 2 ** 31 - 1, expected: 2 ** 31 - 1 },
])('a server minimum of $minimum ms survives the local cap', async ({ minimum, expected }, tc) => {
	vi.useFakeTimers()
	using random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
	let starts: number[] = []

	let result = retry({ signal: tc.signal, budget: 2 }, () => {
		starts.push(performance.now())

		if (starts.length === 1) {
			throw overloadedError(minimum)
		}
	})

	await vi.runAllTimersAsync()
	await result

	expect(starts).toEqual([0, expected])
	expect(random).toHaveBeenCalledOnce()
})

test('concurrent users of the same stream config have independent backoff', async (tc) => {
	vi.useFakeTimers()
	using random = vi.spyOn(Math, 'random').mockReturnValue(0)
	let config = { ...defaultStreamRetryConfig, signal: tc.signal, budget: 3 }

	function run() {
		let starts: number[] = []

		return retry(config, () => {
			starts.push(performance.now())

			if (starts.length < 3) {
				throw new RpcError(Status.UNAVAILABLE, 'offline')
			}

			return starts
		})
	}

	let both = Promise.all([run(), run()])
	await vi.runAllTimersAsync()

	expect(await both).toEqual([
		[0, 10, 30],
		[0, 10, 30],
	])
	expect(random).toHaveBeenCalledTimes(4)
})
