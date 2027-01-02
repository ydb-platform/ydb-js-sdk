import { channel } from 'node:diagnostics_channel'
import { create } from '@bufbuild/protobuf'
import { withResolvers } from '@ydbjs/abortable'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { RollbackTransactionResponseSchema } from '@ydbjs/api/query'
import { query } from '@ydbjs/query'
import { ServerError, Status } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { resultPart, startClientServer } from '../../packages/query/src/client.fixtures.ts'
import { statusDetails } from './grpc-status.ts'

test.for([
	{ strategy: 0, expected: 20 },
	{ strategy: 200, expected: 60 },
])(
	'counts transaction rollback toward the server wait with strategy $strategy',
	async ({ strategy, expected }, tc) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		let now = 0
		using clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
		void clock

		let onRetry = vi.fn()
		let waiting = withResolvers<void>()
		let completed = channel('ydb:retry.attempt.completed')
		let observe = () => waiting.resolve()

		completed.subscribe(observe)
		tc.onTestFinished(() => {
			completed.unsubscribe(observe)
			vi.useRealTimers()
		})

		using server = await startClientServer({
			async *executeQuery(_request, context) {
				if (server.executions.length === 1) {
					now += 60
					context.trailer.set(
						'grpc-status-details-bin',
						statusDetails(2006, 0n, 100_000_000)
					)
					throw new ServerError(Status.RESOURCE_EXHAUSTED, 'busy')
				}

				yield resultPart([1])
			},
			async rollbackTransaction() {
				now += 80

				return create(RollbackTransactionResponseSchema, {
					status: StatusIds_StatusCode.SUCCESS,
				})
			},
		})

		await using sql = query(server.driver)

		let pending = sql.transaction(
			{ signal: tc.signal, retry: { strategy, budget: 2 }, onRetry },
			async (tx) => await tx`SELECT 1 AS id`
		)

		await Promise.race([waiting.promise, pending])

		// Node may wake a timer a fraction of a millisecond before its deadline.
		now += expected - 0.25
		await vi.advanceTimersByTimeAsync(expected)

		expect(onRetry).not.toHaveBeenCalled()

		now += 0.25
		await vi.advanceTimersByTimeAsync(1)

		expect(onRetry).toHaveBeenCalledOnce()
		await expect(pending).resolves.toEqual([[{ id: 1 }]])
		expect(server.rollbacks).toHaveLength(1)
		expect(server.commits).toHaveLength(1)
	}
)
