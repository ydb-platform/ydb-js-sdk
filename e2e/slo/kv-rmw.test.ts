import { randomUUID } from 'node:crypto'
import { expect, inject, test } from 'vitest'

import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'

import { queryRmwAdapter, rmwTables, setupRmw, teardownRmw } from '../../tests/slo/lib/kv-rmw.ts'

test('replays a committed RMW once when the first successful commit reply is lost', async (tc) => {
	let endpoint = inject('connectionString')
	using worker = new Driver(endpoint)
	using observer = new Driver(endpoint)
	await Promise.all([worker.ready(tc.signal), observer.ready(tc.signal)])
	await using write = query(worker)
	await using inspect = query(observer)
	let tables = rmwTables(randomUUID().replaceAll('-', ''))
	await setupRmw(inspect, tables, 1)
	try {
		let lost = false
		let createClient = worker.createClient.bind(worker)
		worker.createClient = (service, ...target) => {
			let client = createClient(service, ...target)
			if (!Object.hasOwn(service, 'commitTransaction')) return client

			// YDB commits the transaction before the caller sees an uncertain outcome.
			let commit = Reflect.get(client, 'commitTransaction') as (
				...args: unknown[]
			) => Promise<{ status: StatusIds_StatusCode }>
			return Object.defineProperty(
				Object.create(client) as typeof client,
				'commitTransaction',
				{
					async value(...args: unknown[]) {
						let reply = await Reflect.apply(commit, client, args)
						if (!lost && reply.status === StatusIds_StatusCode.SUCCESS) {
							lost = true
							throw new YDBError(StatusIds_StatusCode.UNDETERMINED, [])
						}
						return reply
					},
				}
			)
		}
		let operation = {
			op_id: 'uncertain',
			counter_id: 0n,
			delta: 7n,
			generation: tables.generation,
		}
		let attempts = 0
		await queryRmwAdapter(write, tables, 5000).apply(operation, () => attempts++)
		expect(lost).toBe(true)
		expect(attempts).toBeGreaterThanOrEqual(2)
		expect(await queryRmwAdapter(inspect, tables, 5000).read()).toEqual({
			ledger: [operation],
			counters: [{ counter_id: 0n, generation: tables.generation, value: 7n, version: 1n }],
		})
	} finally {
		await teardownRmw(inspect, tables)
	}
})
