import { createTopicWriter } from '@ydbjs/topic/writer'
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'

function metadata(value: unknown): Record<string, Uint8Array> {
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value)
		} catch {
			throw new TypeError('Metadata must be a JSON object')
		}
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('Metadata must be a JSON object')
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, text]) => {
			if (typeof text !== 'string') throw new TypeError('Metadata values must be strings')
			return [key, Buffer.from(text)]
		})
	)
}

function routing(ctx: IExecuteFunctions) {
	switch (ctx.getNodeParameter('routing', 0)) {
		case 'auto':
			return {}
		case 'group': {
			let messageGroupId = ctx.getNodeParameter('group', 0)
			if (typeof messageGroupId !== 'string' || !messageGroupId) {
				throw new TypeError('Specify a message group')
			}
			return { messageGroupId }
		}
		case 'partition': {
			let partition = ctx.getNodeParameter('partition', 0)
			if (
				typeof partition !== 'number' ||
				!Number.isSafeInteger(partition) ||
				partition < 0
			) {
				throw new TypeError('Partition must be a non-negative integer')
			}
			return { partitionId: BigInt(partition) }
		}
		default:
			throw new TypeError('Select a routing mode')
	}
}

export class YdbTopic implements INodeType {
	methods = ydbMethods
	description: INodeTypeDescription = {
		...ydbNode,
		name: 'ydbTopic',
		displayName: 'YDB Topic',
		description: 'Publish one message per input item and wait for acknowledgements',
		group: ['output'],
		defaults: { name: 'YDB Topic' },
		inputs: ['main'],
		outputs: ['main'],
		properties: [
			{
				displayName: 'Topic Path',
				name: 'topic',
				type: 'string',
				default: '',
				required: true,
				noDataExpression: true,
			},
			{
				displayName: 'Payload',
				name: 'format',
				type: 'options',
				default: 'json',
				noDataExpression: true,
				options: [
					{ name: 'Input Item as JSON', value: 'json' },
					{ name: 'Text', value: 'text' },
				],
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				default: '',
				displayOptions: { show: { format: ['text'] } },
			},
			{
				displayName: 'Metadata',
				name: 'metadata',
				type: 'json',
				default: '{}',
				description: 'JSON object of string values',
			},
			{
				displayName: 'Routing',
				name: 'routing',
				type: 'options',
				default: 'auto',
				noDataExpression: true,
				options: [
					{ name: 'Automatic', value: 'auto' },
					{ name: 'Message Group', value: 'group' },
					{ name: 'Partition', value: 'partition' },
				],
			},
			{
				displayName: 'Message Group',
				name: 'group',
				type: 'string',
				required: true,
				default: '',
				noDataExpression: true,
				displayOptions: { show: { routing: ['group'] } },
			},
			{
				displayName: 'Partition ID',
				name: 'partition',
				type: 'number',
				default: 0,
				typeOptions: { minValue: 0 },
				noDataExpression: true,
				displayOptions: { show: { routing: ['partition'] } },
			},
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let items = this.getInputData()
		if (items.length === 0) return [[]]
		let topic = this.getNodeParameter('topic', 0)
		let format = this.getNodeParameter('format', 0)
		if (typeof topic !== 'string' || !topic.trim()) throw new TypeError('Specify a topic path')
		if (format !== 'json' && format !== 'text') throw new TypeError('Select a payload format')
		let route = routing(this)
		using linked = linkOperation(this)
		let { signal } = linked
		using driver = await connect(this, signal)
		using writer = createTopicWriter(driver, { topic, ...route })
		let confirmed = 0
		let bytes = 0
		try {
			for (let [index, item] of items.entries()) {
				signal.throwIfAborted()
				let text =
					format === 'json'
						? JSON.stringify(item.json)
						: this.getNodeParameter('text', index)
				if (typeof text !== 'string') throw new TypeError('Text must be a string')
				let payload = Buffer.from(text)
				writer.write(payload, {
					metadataItems: metadata(this.getNodeParameter('metadata', index)),
				})
				bytes += payload.byteLength
				if (index + 1 - confirmed >= 100 || bytes >= 8 * 1024 * 1024) {
					// Drain each batch before admitting more messages to the writer.
					// oxlint-disable-next-line no-await-in-loop
					await writer.flush(signal)
					confirmed = index + 1
					bytes = 0
				}
			}
			await writer.close(signal)
		} catch (cause) {
			if (signal.aborted) throw signal.reason
			throw new Error(
				`YDB Topic publish failed after ${confirmed} confirmed items. Later items may have been written.`,
				{ cause }
			)
		}
		return [
			items.map((_, item) => ({ json: { topic, acknowledged: true }, pairedItem: { item } })),
		]
	}
}
