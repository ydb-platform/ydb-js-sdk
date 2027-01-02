import { expect, test, vi } from 'vitest'

import { overloadedError } from '../../../tests/rpc/grpc-status.ts'
import { topic } from './index.ts'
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
			let client = topic(peer.driver)
			let streamClient =
				kind === 'reader'
					? client.createReader({ ...options, consumer: 'c' })
					: client.createWriter({ ...options, producer: 'p' })
			tc.onTestFinished(() => streamClient.destroy())

			let stream = await peer.waitForNextStream()
			await stream.waitForInit()

			await vi.advanceTimersByTimeAsync(rejectAt)
			let error = overloadedError(hint)
			await vi.advanceTimersByTimeAsync(elapsed)
			jitter.mockReturnValue(0)

			let attempts: number[] = []
			void peer.waitForNextStream().then(() => attempts.push(performance.now()))

			stream.fail(error)
			await vi.advanceTimersByTimeAsync((retryAt ?? 30_300) - performance.now())

			expect(attempts).toEqual(retryAt === undefined ? [] : [retryAt])

			let failure = await streamClient.close().catch((cause: unknown) => cause)

			expect(failure).toBe(retryAt === undefined ? error : undefined)
		}
	)
}
