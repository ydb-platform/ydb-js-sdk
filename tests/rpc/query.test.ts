import { tracingChannel } from 'node:diagnostics_channel'
import { create } from '@bufbuild/protobuf'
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
		let now = 0
		using clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
		void clock
		let trace = tracingChannel<{ backoffMs: number }>('tracing:ydb:retry.attempt')
		let waits: number[] = []
		let observe = (event: unknown) => waits.push((event as { backoffMs: number }).backoffMs)
		trace.start.subscribe(observe)
		tc.onTestFinished(() => {
			trace.start.unsubscribe(observe)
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
		let rows = await sql.transaction(
			{ signal: tc.signal, retry: { strategy, budget: 2 } },
			async (tx) => await tx`SELECT 1 AS id`
		)
		expect(rows).toEqual([[{ id: 1 }]])
		expect(server.rollbacks).toHaveLength(1)
		expect(server.commits).toHaveLength(1)
		expect(waits).toEqual([0, expected])
	}
)
