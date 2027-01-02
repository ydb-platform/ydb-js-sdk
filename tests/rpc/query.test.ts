import { channel } from 'node:diagnostics_channel'

import { create } from '@bufbuild/protobuf'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { RollbackTransactionResponseSchema } from '@ydbjs/api/query'
import { query } from '@ydbjs/query'
import { RpcError, Status } from '@ydbjs/grpc'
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
		let waiting = Promise.withResolvers<void>()
		let completed = channel('ydb:retry.attempt.completed')
		let observe = () => waiting.resolve()

		completed.subscribe(observe)
		tc.onTestFinished(() => {
			completed.unsubscribe(observe)
			vi.useRealTimers()
		})

		using server = await startClientServer({
			async *executeQuery() {
				if (server.executions.length === 1) {
					now += 60

					throw new RpcError(Status.RESOURCE_EXHAUSTED, 'busy', {
						'grpc-status-details-bin': statusDetails(2006, 0n, 100_000_000),
					})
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

test('a budget exhausted by the last RPC error skips backoff after rollback', async (tc) => {
	using server = await startClientServer({
		async *executeQuery() {
			if (server.executions.length === 1) {
				throw new RpcError(Status.RESOURCE_EXHAUSTED, 'busy', {
					'grpc-status-details-bin': statusDetails(2006),
				})
			}

			yield resultPart([1])
		},
	})
	await using sql = query(server.driver)
	let onRetry = vi.fn()
	let strategy = vi.fn(() => 0)

	let result = sql.transaction(
		{
			signal: tc.signal,
			retry: { budget: ({ error }) => (error ? 1 : 3), strategy },
			onRetry,
		},
		async (tx) => await tx`SELECT 1 AS id`
	)

	await expect(result).rejects.toMatchObject({ code: Status.RESOURCE_EXHAUSTED, details: 'busy' })
	expect(server.executions).toHaveLength(1)
	expect(server.rollbacks).toHaveLength(1)
	expect(strategy).not.toHaveBeenCalled()
	expect(onRetry).not.toHaveBeenCalled()
})
