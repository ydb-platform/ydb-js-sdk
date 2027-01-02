import { ClientError, Status } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { overloadedError } from '../../../tests/rpc/grpc-status.ts'
import { TopicWriter, topic } from './index.ts'
import { makeFakeTopicDriver as readerPeer } from './reader/reader.fixtures.ts'
import { makeFakeTopicDriver as writerPeer } from './writer/writer.fixtures.ts'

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
