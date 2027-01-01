import { randomUUID } from 'node:crypto'
import { linkSignals } from '@ydbjs/abortable'
import { CoordinationClient } from '@ydbjs/coordination'
import { Driver } from '@ydbjs/core'
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow'
import { expect, inject, test } from 'vitest'

import { YdbCoordination } from '../src/YdbCoordination.node.ts'

// n8n controls when a child returns. Use real YDB sessions for each caller.
function run(
	path: string,
	signal: AbortSignal,
	executeWorkflow: IExecuteFunctions['executeWorkflow'],
	options: IDataObject = {}
) {
	let parameters: IDataObject = {
		path,
		key: 'imports',
		resource: 'mutex',
		waitMs: 0,
		workflowId: 'child',
		...options,
	}

	let context = {
		getMode: () => 'trigger',
		getExecutionId: () => 'parent-run',
		getWorkflow: () => ({ id: 'parent' }),
		getCredentials: async () => ({
			connectionString: inject('connectionString'),
			auth: 'anonymous',
		}),
		getNodeParameter: (name: string) => parameters[name],
		getInputData: () => [{ json: { job: 'example' } }],
		getExecutionCancelSignal: () => signal,
		executeWorkflow,
	} as unknown as IExecuteFunctions

	return new YdbCoordination().execute.call(context)
}

let result = { executionId: '1', data: [[{ json: { finished: true } }]] }

test('A concurrent YDB Coordination call returns Busy until the child finishes', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)

	let client = new CoordinationClient(driver)
	let path = driver.database + '/n8n_' + randomUUID().replaceAll('-', '')
	await client.createNode(path, {}, signal)

	try {
		let busy = async () => {
			throw new Error('Second child must not start')
		}

		let response = await run(path, signal, async (child, items, _, options) => {
			expect(child).toEqual({ id: 'child' })
			expect(items).toEqual([{ json: { job: 'example' } }])
			expect(options?.doNotWaitToFinish).toBe(false)
			expect(options?.parentExecution).toEqual({
				workflowId: 'parent',
				executionId: 'parent-run',
				shouldResume: false,
			})

			expect(await run(path, signal, busy)).toMatchObject([
				[],
				[{ json: { job: 'example' } }],
			])
			expect(await run(path, signal, busy, { waitMs: 100 })).toMatchObject([
				[],
				[{ json: { job: 'example' } }],
			])

			return result
		})

		expect(response).toEqual([
			[
				{
					json: { executionId: '1', outputs: [[{ finished: true }]] },
					pairedItem: [{ item: 0 }],
				},
			],
			[],
		])

		await expect(
			run(path, signal, async () => ({ ...result, waitTill: new Date() }))
		).rejects.toThrow('suspended')

		await expect(
			run(path, signal, async () => {
				throw new Error('Child failure')
			})
		).rejects.toThrow('Child failure')

		expect(await run(path, signal, async () => result)).toEqual(response)
	} finally {
		await client.dropNode(path, AbortSignal.timeout(10_000))
	}
})

test('YDB Coordination uses one preconfigured semaphore slot and cancels a queued call', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)

	let client = new CoordinationClient(driver)
	let path = driver.database + '/n8n_' + randomUUID().replaceAll('-', '')
	await client.createNode(path, {}, signal)

	try {
		await using observer = await client.createSession(path, {}, signal)
		let slots = observer.semaphore('imports')
		await slots.create({ limit: 1 }, signal)

		await run(
			path,
			signal,
			async () => {
				expect((await slots.describe({}, signal)).count).toBe(1n)

				let ac = new AbortController()
				using caller = linkSignals(ac.signal, signal)

				let cancelled = run(
					path,
					caller.signal,
					async () => {
						throw new Error('Unexpected child')
					},
					{ resource: 'semaphore', waitMs: 30000 }
				)
				let outcome = cancelled.catch((error: unknown) => error)

				try {
					await expect
						.poll(
							async () =>
								(await slots.describe({ waiters: true }, signal)).waiters?.length
						)
						.toBe(1)
				} finally {
					ac.abort(new Error('Stop waiting'))
				}

				expect(await outcome).toBe(ac.signal.reason)

				return result
			},
			{ resource: 'semaphore' }
		)

		expect((await slots.describe({}, signal)).count).toBe(0n)
	} finally {
		await client.dropNode(path, AbortSignal.timeout(10_000))
	}
})
