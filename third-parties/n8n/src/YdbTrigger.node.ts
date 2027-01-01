import { abortable, linkSignals } from '@ydbjs/abortable'
import type { Driver } from '@ydbjs/core'
import type { TopicMessage } from '@ydbjs/topic/message'
import { createTopicReader } from '@ydbjs/topic/reader'
import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IRun,
	ITriggerFunctions,
	ITriggerResponse,
} from 'n8n-workflow'

import { connect, ydbMethods, ydbNode } from './connection.js'

let utf8 = new TextDecoder('utf-8', { fatal: true })

function decode(message: TopicMessage, format: string): INodeExecutionData {
	let session = message.partitionSession.deref()

	if (!session || session.isStopped || message.offset === undefined) {
		throw new Error('Cannot deliver a message without its active partition and offset')
	}

	let json: IDataObject = {
		topic: session.topicPath,
		partition: session.partitionId.toString(),
		offset: message.offset.toString(),
		producer: message.producer,
		seqNo: message.seqNo.toString(),
		metadata: Object.fromEntries(
			Object.entries(message.metadataItems ?? {}).map(([key, value]) => [
				key,
				utf8.decode(value),
			])
		),
	}

	let text = utf8.decode(message.payload)

	if (format === 'text') {
		json.payload = text

		return { json }
	}

	try {
		// Native CDC keys can exceed the exact integer range of n8n numbers.
		json.payload = JSON.parse(text, (_key, value, context?: { source: string }) => {
			if (typeof value !== 'number' || Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
				return value
			}

			if (!context?.source) {
				throw new RangeError('Unsafe JSON number')
			}

			return context.source
		})
	} catch {
		throw new Error(`Invalid JSON at partition ${json.partition}, offset ${json.offset}`)
	}

	if (format === 'cdc') {
		let event = json.payload as IDataObject

		if (!event || typeof event !== 'object') {
			throw new Error('Expected a YDB JSON changefeed event')
		}

		if ('resolved' in event) {
			json.operation = 'resolved'
		} else {
			if (!Array.isArray(event.key) || !('update' in event || 'erase' in event)) {
				throw new Error('Expected a YDB JSON changefeed event with key and update or erase')
			}

			json.key = event.key
			json.operation = 'erase' in event ? 'erase' : 'update'
		}
	}

	return { json }
}

async function consume(
	ctx: ITriggerFunctions,
	driver: Driver,
	topic: string,
	consumer: string,
	format: string,
	limit: number,
	signal: AbortSignal
) {
	using reader = createTopicReader(driver, { topic, consumer, recoveryWindowMs: 30_000 })

	for await (let batch of reader.read({ limit, signal })) {
		signal.throwIfAborted()

		let items = batch.map((message) => decode(message, format))

		if (ctx.getMode() === 'manual') {
			return items
		}

		let done = ctx.helpers.createDeferredPromise<IRun>()

		try {
			ctx.emit([items], undefined, done)
		} catch (error) {
			void done.promise.catch(() => {})
			throw error
		}

		// emit() only starts a run. Keep one batch in flight until the run and its commit finish.
		using deadline = linkSignals(signal, AbortSignal.timeout(3_600_000))
		let run = await abortable(deadline.signal, done.promise)
		deadline.signal.throwIfAborted()

		if (run?.status !== 'success' || run.waitTill || run.data?.resultData?.error) {
			throw new Error('Workflow success was not confirmed. YDB offsets were not committed.')
		}

		if (batch.some((message) => !message.alive)) {
			throw new Error('Partition reassigned before commit')
		}

		await abortable(deadline.signal, reader.commit(batch))
	}

	return undefined
}

export class YdbTrigger implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/topic-reader.svg',
		name: 'ydbTrigger',
		displayName: 'YDB Topic Reader',
		description: 'Start a workflow from topic messages or a table changefeed (CDC)',
		group: ['trigger'],
		defaults: { name: 'YDB Topic Reader' },
		inputs: [],
		outputs: ['main'],
		properties: [
			{
				displayName: 'Message Format',
				name: 'format',
				description: 'Use Table Changes (CDC) for a native YDB JSON changefeed.',
				type: 'options',
				default: 'json',
				options: [
					{ name: 'JSON', value: 'json' },
					{ name: 'Text', value: 'text' },
					{ name: 'Table Changes (CDC)', value: 'cdc' },
				],
			},
			{
				displayName: 'Topic or Changefeed Path',
				name: 'topic',
				type: 'string',
				required: true,
				default: '',
				placeholder: '/local/manuals/updates',
			},
			{
				displayName: 'Consumer',
				name: 'consumer',
				type: 'string',
				required: true,
				default: '',
				description: 'Existing consumer. Use a separate consumer for previews.',
			},
			{
				displayName: 'Maximum Batch Size',
				name: 'batchSize',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 1, maxValue: 1000 },
			},
		],
	}

	async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
		let manual = this.getMode() === 'manual'

		if (!manual && this.getWorkflowSettings().engineType === 'v2') {
			throw new Error(
				'Use Engine v1. YDB Topic Reader must wait for workflow completion before committing offsets.'
			)
		}

		let topic = this.getNodeParameter('topic')
		let consumer = this.getNodeParameter('consumer')
		let format = this.getNodeParameter('format')
		let limit = this.getNodeParameter('batchSize')

		if (typeof topic !== 'string' || !topic.trim()) {
			throw new TypeError('Specify a topic or changefeed path')
		}

		if (typeof consumer !== 'string' || !consumer.trim()) {
			throw new TypeError('Specify an existing consumer')
		}

		if (format !== 'cdc' && format !== 'json' && format !== 'text') {
			throw new TypeError('Select a message format')
		}

		if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
			throw new RangeError('Batch size must be an integer between 1 and 1000')
		}

		let controller = new AbortController()
		let driver = await connect(this, AbortSignal.timeout(10_000))
		let task: Promise<void> | undefined

		let run = async () => {
			let items: INodeExecutionData[] | undefined

			try {
				items = await consume(
					this,
					driver,
					topic,
					consumer,
					format,
					limit,
					controller.signal
				)
			} catch (error) {
				if (!controller.signal.aborted) {
					this.emitError(
						error instanceof Error
							? error
							: new Error('YDB reader failed', { cause: error })
					)

					return
				}
			} finally {
				driver.close()
			}

			// n8n waits for an emission even after it closes a cancelled manual trigger.
			if (manual) {
				this.emit(items && !controller.signal.aborted ? [items] : [])
			}
		}

		let start = () => {
			controller.signal.throwIfAborted()
			task ??= run()
		}

		let closeFunction = async () => {
			controller.abort()

			if (task) {
				await task
			} else {
				driver.close()
			}
		}

		if (manual) {
			return { closeFunction, manualTriggerFunction: async () => start() }
		}

		start()

		return { closeFunction }
	}
}
