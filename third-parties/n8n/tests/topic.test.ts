import { randomUUID } from 'node:crypto'
import { abortable } from '@ydbjs/abortable'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import type { IDataObject, IExecuteFunctions, IRun, ITriggerFunctions } from 'n8n-workflow'
import { expect, inject, test } from 'vitest'

import { YdbTopic } from '../src/YdbTopic.node.ts'
import { YdbTrigger } from '../src/YdbTrigger.node.ts'

let credentials = async () => ({ connectionString: inject('connectionString'), auth: 'anonymous' })

// n8n owns the run-completion promise. The test controls when the child run settles.
async function consume(
	signal: AbortSignal,
	topic: string,
	emit: (item: IDataObject, done: Parameters<ITriggerFunctions['emit']>[2]) => void,
	options: { manual?: boolean; cdc?: boolean } = {}
) {
	let parameters: IDataObject = {
		topic,
		consumer: 'workflow',
		format: options.cdc ? 'cdc' : 'json',
		batchSize: 1,
	}

	let stopped = Promise.withResolvers<void>()

	let context = {
		getCredentials: credentials,
		getNodeParameter: (key: string) => parameters[key],
		getMode: () => (options.manual ? 'manual' : 'trigger'),
		getWorkflowSettings: () => ({}),
		helpers: { createDeferredPromise: () => Promise.withResolvers<IRun>() },
		emit: (...[items, , done]: Parameters<ITriggerFunctions['emit']>) => {
			emit(items[0]![0]!.json, done)

			if (!done) {
				stopped.resolve()
			}
		},
		emitError: stopped.reject,
	} as unknown as ITriggerFunctions

	let trigger = await new YdbTrigger().trigger.call(context)

	return {
		start: trigger.manualTriggerFunction,
		stopped: abortable(signal, stopped.promise),
		[Symbol.asyncDispose]: async () => {
			stopped.resolve()
			await trigger.closeFunction!()
		},
	}
}

test('Topic advances only successful runs and replays after preview, rejection or shutdown', async ({
	signal,
}) => {
	let topic = 'n8n_topic_' + randomUUID().replaceAll('-', '')
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let path = sql.identifier(topic)

	await sql`CREATE TOPIC ${path} (CONSUMER workflow)`.signal(signal)

	try {
		let parameters: IDataObject = {
			topic,
			format: 'json',
			routing: 'partition',
			partition: 0,
			metadata: '{"source":"test"}',
		}

		let publisher = {
			getCredentials: credentials,
			getInputData: () => [{ json: { job: 1 } }, { json: { job: 2 } }],
			getExecutionCancelSignal: () => signal,
			getNodeParameter: (name: string) => parameters[name],
		} as unknown as IExecuteFunctions

		expect(await new YdbTopic().execute.call(publisher)).toMatchObject([
			[
				{ json: { acknowledged: true }, pairedItem: { item: 0 } },
				{ json: { acknowledged: true }, pairedItem: { item: 1 } },
			],
		])

		{
			await using preview = await consume(
				signal,
				topic,
				(item) => {
					expect(item).toMatchObject({
						offset: '0',
						partition: '0',
						payload: { job: 1 },
						metadata: { source: 'test' },
					})
				},
				{ manual: true }
			)

			await preview.start!()
			await preview.stopped
		}

		{
			await using failed = await consume(signal, topic, (item, done) => {
				expect(item.offset).toBe('0')
				done!.reject(new Error('Execution rejected'))
			})

			await expect(failed.stopped).rejects.toThrow('Execution rejected')
		}

		{
			let next = Promise.withResolvers<() => void>()

			await using listener = await consume(signal, topic, (item, done) => {
				let complete = () => done!.resolve({ status: 'success' } as IRun)

				if (item.offset === '0') {
					complete()
				} else {
					next.resolve(complete)
				}
			})

			let complete = await abortable(signal, Promise.race([next.promise, listener.stopped]))
			await listener[Symbol.asyncDispose]()
			complete!()
		}

		{
			await using preview = await consume(
				signal,
				topic,
				(item) => {
					expect(item).toMatchObject({ offset: '1', payload: { job: 2 } })
				},
				{ manual: true }
			)

			await preview.start!()
			await preview.stopped
		}
	} finally {
		await sql`DROP TOPIC ${path}`.signal(AbortSignal.timeout(10_000))
	}
})

test('CDC preserves Uint64 keys and distinguishes updates from deletions', async ({ signal }) => {
	let table = 'n8n_cdc_' + randomUUID().replaceAll('-', '')
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let path = sql.identifier(table)
	let topic = table + '/updates'

	await sql`CREATE TABLE ${path} (id Uint64 NOT NULL, content Utf8, PRIMARY KEY (id))`.signal(
		signal
	)

	try {
		await sql`ALTER TABLE ${path} ADD CHANGEFEED updates WITH (FORMAT = "JSON", MODE = "NEW_IMAGE")`.signal(
			signal
		)
		await sql`ALTER TOPIC ${sql.identifier(topic)} ADD CONSUMER workflow`.signal(signal)

		await sql`UPSERT INTO ${path} (id, content) VALUES (9007199254740993ul,"Guide"u)`.signal(
			signal
		)
		await sql`DELETE FROM ${path} WHERE id=9007199254740993ul`.signal(signal)

		let events: IDataObject[] = []

		await using listener = await consume(
			signal,
			topic,
			(item, done) => {
				events.push(item)
				done!.resolve({ status: events.length === 1 ? 'success' : 'error' } as IRun)
			},
			{ cdc: true }
		)

		await expect(listener.stopped).rejects.toThrow('Workflow success was not confirmed')
		expect(events).toMatchObject([
			{
				operation: 'update',
				key: ['9007199254740993'],
				payload: { newImage: { content: 'Guide' } },
			},
			{ operation: 'erase', key: ['9007199254740993'] },
		])
	} finally {
		await sql`DROP TABLE ${path}`.signal(AbortSignal.timeout(10_000))
	}
})

test('cancelling an empty manual preview settles the n8n run without a message', async ({
	signal,
}) => {
	let topic = 'n8n_empty_' + randomUUID().replaceAll('-', '')
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let path = sql.identifier(topic)

	await sql`CREATE TOPIC ${path} (CONSUMER workflow)`.signal(signal)

	try {
		let emissions: unknown[] = []
		let parameters: IDataObject = { topic, consumer: 'workflow', format: 'json', batchSize: 1 }

		let ctx = {
			getMode: () => 'manual',
			getNodeParameter: (name: string) => parameters[name],
			getCredentials: credentials,
			emit: (data: unknown) => emissions.push(data),
			emitError: (error: Error) => emissions.push(error),
		} as unknown as ITriggerFunctions

		let preview = await new YdbTrigger().trigger.call(ctx)
		await preview.manualTriggerFunction!()
		await preview.closeFunction!()
		await preview.closeFunction!()

		expect(emissions).toEqual([[]])
	} finally {
		await sql`DROP TOPIC ${path}`.signal(AbortSignal.timeout(10000))
	}
})

test('YDB Topic Reader rejects active Engine v2 workflows before opening a reader', async () => {
	let context = {
		getMode: () => 'trigger',
		getWorkflowSettings: () => ({ engineType: 'v2' }),
	} as unknown as ITriggerFunctions

	await expect(new YdbTrigger().trigger.call(context)).rejects.toThrow('Engine v1')
})
