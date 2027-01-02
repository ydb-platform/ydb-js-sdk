import { withResolvers } from '@ydbjs/abortable'
import { ClientError, Status } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { overloadedError } from '../../../tests/rpc/grpc-status.ts'
import { TopicWriter, topic } from './index.ts'
import { makeFakeTopicDriver as readerPeer } from './reader/reader.fixtures.ts'
import {
	initResponse,
	writeResponse,
	makeFakeTopicDriver as writerPeer,
} from './writer/writer.fixtures.ts'

// Hold the transport open past the init watchdog and control the order of its reply and timers.
for (let kind of ['reader', 'writer']) {
	test.for([
		{ rejectAt: 0, hint: 800, elapsed: 300, retryAt: 800 },
		{ rejectAt: 30_010, hint: 800, elapsed: 0, retryAt: 30_810 },
		{ rejectAt: 30_010, hint: 1, elapsed: 0, retryAt: 30_050 },
		{ rejectAt: 30_010, hint: 800, elapsed: 0, retryAt: undefined },
	])(
		`${kind} receives RetryInfo($hint ms) at $rejectAt ms with next attempt $retryAt`,
		async ({ rejectAt, hint, elapsed, retryAt }, tc) => {
			vi.useFakeTimers()
			let jitter = vi.spyOn(Math, 'random').mockReturnValue(0.999)
			tc.onTestFinished(() => {
				jitter.mockRestore()
				vi.clearAllTimers()
				vi.useRealTimers()
			})

			let peer = kind === 'reader' ? readerPeer() : writerPeer()
			let options = { topic: '/t', recoveryWindowMs: retryAt === undefined ? 300 : 2000 }

			let client =
				kind === 'reader'
					? topic(peer.driver).createReader({ ...options, consumer: 'c' })
					: new TopicWriter(peer.driver, { ...options, producer: 'p' })
			tc.onTestFinished(() => client.destroy())

			let stream = await peer.waitForNextStream()
			await stream.waitForInit()

			await vi.advanceTimersByTimeAsync(rejectAt)
			let error = await overloadedError(hint)
			await vi.advanceTimersByTimeAsync(elapsed)
			jitter.mockReturnValue(0)

			let attempts: number[] = []
			void peer.waitForNextStream().then(() => attempts.push(performance.now()))

			stream.fail(error)
			await vi.advanceTimersByTimeAsync((retryAt ?? 30_300) - performance.now())

			expect(attempts).toEqual(retryAt === undefined ? [] : [retryAt])

			let failure = await client.close().catch((cause: unknown) => cause)

			expect(failure).toBe(retryAt === undefined ? error : undefined)
		}
	)
}

test.for([
	{ strategy: 0, rejectAt: 0, retryAt: 800 },
	{ strategy: 1300, rejectAt: 200, retryAt: 1300 },
	{ strategy: 0, rejectAt: 30_010, retryAt: 30_810 },
	{ strategy: 31_000, rejectAt: 30_010, retryAt: 31_000 },
	{
		strategy: 3_000_000_000,
		rejectAt: 30_010,
		retryAt: undefined,
		error: new ClientError('/topic', Status.UNAVAILABLE, 'network'),
	},
])(
	'factory writer respects strategy $strategy and a rejection at $rejectAt ms',
	async ({ strategy, rejectAt, retryAt, error }, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.clearAllTimers()
			vi.useRealTimers()
		})

		let peer = writerPeer()
		let retries: number[] = []

		let writer = topic(peer.driver).createWriter({
			topic: '/t',
			producer: 'p',
			retryConfig: () => ({ retry: true, budget: 2, strategy }),
		})
		tc.onTestFinished(() => writer.destroy())

		let stream = await peer.waitForNextStream()
		await stream.waitForInit()

		await vi.advanceTimersByTimeAsync(rejectAt)
		void peer.waitForNextStream().then(() => retries.push(performance.now()))

		stream.fail(error ?? (await overloadedError(800)))
		await vi.advanceTimersByTimeAsync(retryAt === undefined ? 1 : retryAt - rejectAt)

		expect(retries).toEqual(retryAt === undefined ? [] : [retryAt])

		let failure = await writer.close().catch((cause: unknown) => cause)

		expect(failure).toBe(error)
	}
)

test('factory writer starts its first stream budget and init timeout after discovery', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	let peer = writerPeer()
	let ready = withResolvers<void>()
	vi.spyOn(peer.driver, 'ready').mockReturnValue(ready.promise)

	let writer = topic(peer.driver).createWriter({
		topic: '/t',
		retryConfig: () => ({ retry: true, budget: 1, strategy: 1000 }),
	})
	tc.onTestFinished(() => writer.destroy())

	writer.write(Uint8Array.of(1))
	let failed = vi.fn()
	let pending = writer.flush().catch(failed)

	await vi.advanceTimersByTimeAsync(35_000)

	expect(failed).not.toHaveBeenCalled()

	ready.resolve()

	let stream = await peer.waitForNextStream()
	await stream.waitForInit()
	await vi.advanceTimersByTimeAsync(29_999)
	stream.respond(initResponse(0n))

	await stream.waitForWrite()
	stream.respond(writeResponse([{ seqNo: 1n }]))

	expect(await pending).toBe(1n)
})

test('factory writer reports failed discovery without retrying an unopened stream', async (tc) => {
	let peer = writerPeer()
	let failure = new Error('Discovery failed')
	let ready = vi.spyOn(peer.driver, 'ready').mockRejectedValue(failure)

	let writer = topic(peer.driver).createWriter({
		topic: '/t',
		retryConfig: () => ({ retry: true, budget: 2, strategy: 0 }),
	})
	tc.onTestFinished(() => writer.destroy())

	writer.write(Uint8Array.of(1))

	await expect(writer.flush()).rejects.toBe(failure)
	expect(ready).toHaveBeenCalledOnce()
})

test.for([
	{ retry: false, strategy: 5, lateRejection: true },
	{ retry: false, strategy: 5 },
	{ retry: () => false, strategy: 1000 },
	{ retry: true, strategy: 3_000_000_000 },
])(
	'factory writer respects its retry policy at init timeout (%o)',
	async ({ lateRejection, retry, strategy }, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.clearAllTimers()
			vi.useRealTimers()
		})

		let peer = writerPeer()
		let onRetry = vi.fn()

		let writer = topic(peer.driver).createWriter({
			topic: '/t',
			retryConfig: () => ({ retry, strategy, budget: 2, onRetry }),
		})
		tc.onTestFinished(() => writer.destroy())

		writer.write(Uint8Array.of(1))
		let pending = writer.flush().catch((error: unknown) => error)

		let first = await peer.waitForNextStream()
		await first.waitForInit()
		await vi.advanceTimersByTimeAsync(30_017)

		let failure = lateRejection
			? await overloadedError(800)
			: new Error('Writer initialization timed out')

		if (lateRejection) {
			first.fail(failure)
		}

		await vi.advanceTimersByTimeAsync(1000)

		expect(onRetry).not.toHaveBeenCalled()
		expect(await Promise.race([pending, peer.waitForNextStream()])).toEqual(failure)
	}
)

test.for([
	{ budget: 2, lateRejection: true },
	{ budget: 2, lateRejection: false },
	{ budget: 3, lateRejection: true },
	{ budget: 3, lateRejection: false },
])(
	'factory writer counts streams on init timeout (budget $budget, late rejection $lateRejection)',
	async ({ budget, lateRejection }, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.clearAllTimers()
			vi.useRealTimers()
		})

		let peer = writerPeer()
		let retries: number[][] = []

		let writer = topic(peer.driver).createWriter({
			topic: '/t',
			retryConfig: () => ({
				retry: true,
				budget,
				strategy: 1000,
				onRetry: ({ attempt }) => retries.push([attempt, performance.now()]),
			}),
		})
		tc.onTestFinished(() => writer.destroy())

		writer.write(Uint8Array.of(1))
		let pending = writer.flush().catch((error: unknown) => error)

		let first = await peer.waitForNextStream()
		await first.waitForInit()
		first.fail(new ClientError('/topic', Status.UNAVAILABLE, 'network'))
		await vi.advanceTimersByTimeAsync(1000)

		let second = await peer.waitForNextStream()
		await second.waitForInit()
		await vi.advanceTimersByTimeAsync(30_300)

		expect(second.wasAborted()).toBe(false)

		let rejection = lateRejection ? await overloadedError(800) : undefined

		if (rejection) {
			second.fail(rejection)
		}

		await vi.advanceTimersByTimeAsync(800)

		let expected = [[1, 1000]]
		let failure = rejection ?? new Error('Writer initialization timed out')

		if (budget === 3) {
			expected.push([2, lateRejection ? 32_100 : 32_000])

			let third = await peer.waitForNextStream()
			await third.waitForInit()

			failure = new Error('third stream failed')
			third.fail(failure)
		}

		expect(retries).toEqual(expected)
		expect(await Promise.race([pending, peer.waitForNextStream()])).toEqual(failure)
	}
)

test.for([
	{ delay: 0, hint: false },
	{ delay: 3_000_000_000, hint: true },
])(
	'factory writer stops on a size rejection or an unsafe backoff ($delay ms)',
	async ({ delay, hint }, tc) => {
		let peer = writerPeer()

		let writer = topic(peer.driver).createWriter({
			topic: '/t',
			producer: 'p',
			retryConfig: () => ({ retry: true, budget: 2, strategy: delay }),
		})
		tc.onTestFinished(() => writer.destroy())

		let stream = await peer.waitForNextStream()
		await stream.waitForInit()

		writer.write(Uint8Array.of(1))
		let pending = writer.flush()

		let error = hint
			? await overloadedError(800)
			: new ClientError(
					'/topic',
					Status.RESOURCE_EXHAUSTED,
					'Received message larger than max (1025 vs. 1024)'
				)

		stream.fail(error)

		await expect(Promise.race([pending, peer.waitForNextStream()])).rejects.toBe(error)
	}
)
