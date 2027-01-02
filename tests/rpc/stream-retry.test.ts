import { abortable, withResolvers } from '@ydbjs/abortable'
import { CoordinationServiceDefinition } from '@ydbjs/api/coordination'
import { TopicServiceDefinition } from '@ydbjs/api/topic'
import { CoordinationClient } from '@ydbjs/coordination'
import { Driver, addClientMiddleware } from '@ydbjs/core'
import { TopicWriter, topic } from '@ydbjs/topic'
import { type CallContext, ClientError, ServerError, Status, createServer } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { sessionStartedResponse } from '../../packages/coordination/src/runtime/session-runtime.fixtures.ts'
import { statusDetails } from './grpc-status.ts'

function openTopicStream(kind: string, driver: Driver) {
	if (kind === 'reader') {
		return topic(driver).createReader({ topic: '/t', consumer: 'c' })
	}

	if (kind === 'writer') {
		return new TopicWriter(driver, { topic: '/t', producer: 'p' })
	}

	return topic(driver).createWriter({
		topic: '/t',
		retryConfig: () => ({ retry: true, strategy: 0 }),
	})
}

test.for([
	{ kind: 'reader', rejectAt: 29_900 },
	{ kind: 'writer', rejectAt: 29_900 },
	{ kind: 'factory writer', rejectAt: 29_900 },
	{ kind: 'writer', rejectAt: 30_010 },
	{ kind: 'coordination', rejectAt: 30 },
])(
	'$kind preserves RetryInfo while middleware holds the rejection received at $rejectAt ms',
	async ({ kind, rejectAt }, tc) => {
		let replacement: Promise<void> | undefined
		let coordination = kind === 'coordination'
		let firstEnded = withResolvers<void>()
		let rejected = withResolvers<void>()
		let attempts: number[] = []

		using middleware = addClientMiddleware(async function* (call, options) {
			attempts.push(performance.now())

			// Advancing an open socket by 30 seconds can trigger the gRPC keepalive timeout.
			if (!coordination && attempts.length === 1) {
				await vi.advanceTimersByTimeAsync(rejectAt)
			}

			try {
				return yield* call.next(call.request, options)
			} catch (error) {
				if (error instanceof ClientError && error.code === Status.RESOURCE_EXHAUSTED) {
					rejected.resolve()
					await new Promise((resolve) => setTimeout(resolve, 300))
				}

				throw error
			} finally {
				firstEnded.resolve()
			}
		})
		void middleware

		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())

		async function* reject(
			_requests: AsyncIterable<unknown>,
			context: CallContext
		): AsyncGenerator<never> {
			context.trailer.set('grpc-status-details-bin', statusDetails(2006))
			yield await Promise.reject(new ServerError(Status.RESOURCE_EXHAUSTED, 'busy'))
		}

		server.add(
			{
				streamRead: TopicServiceDefinition.streamRead,
				streamWrite: TopicServiceDefinition.streamWrite,
			},
			{ streamRead: reject, streamWrite: reject }
		)
		server.add(
			{ session: CoordinationServiceDefinition.session },
			{
				async *session(requests, context) {
					if (attempts.length === 2) {
						yield* reject(requests, context)

						return
					}

					yield sessionStartedResponse(BigInt(attempts.length))
				},
			}
		)

		let port = await server.listen('127.0.0.1:0')

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
		tc.onTestFinished(() => {
			vi.useRealTimers()
		})

		using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
			'ydb.sdk.enable_discovery': false,
		})

		if (coordination) {
			let sessions = new CoordinationClient(driver).openSession(
				'/test',
				{ recoveryWindow: 200, retryBackoff: 30 },
				tc.signal
			)

			let iterator = sessions[Symbol.asyncIterator]()
			await iterator.next()
			replacement = iterator.next().then((result) => result.value?.destroy())

			await abortable(tc.signal, firstEnded.promise)
			await vi.advanceTimersByTimeAsync(rejectAt)
		} else {
			let client = openTopicStream(kind, driver)
			tc.onTestFinished(() => client.destroy())
		}

		await abortable(tc.signal, rejected.promise)

		expect(performance.now()).toBe(rejectAt)

		let retryAt = rejectAt + 1000
		await vi.advanceTimersByTimeAsync(1000)
		await replacement

		expect(attempts).toEqual(coordination ? [0, 30, retryAt] : [0, retryAt])
	}
)
