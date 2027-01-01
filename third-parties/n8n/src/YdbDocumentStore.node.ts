import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow'
import { QueryClient } from '@ydbjs/query'
import { DocumentStore, type JsonData } from '@ydbjs/search'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'
import {
	dimensionsField,
	embeddingModel,
	idField,
	jsonField,
	metadataField,
	modelField,
	objectField,
	stringField,
	tableField,
	textField,
} from './search.js'

let writes = ['create', 'upsert']
let modelOptions = { show: { mode: writes, useEmbeddings: [true] } }
let buildOptions = { show: { mode: ['index'] } }

export class YdbDocumentStore implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/document-store.svg',
		name: 'ydbDocumentStore',
		displayName: 'YDB Document Store',
		group: ['transform'],
		description: 'Store and replace versioned documents and read neighboring passages',
		defaults: { name: 'YDB Document Store' },
		inputs: `={{ $parameter.mode === 'index' || (['create','upsert'].includes($parameter.mode) && $parameter.useEmbeddings)
			? ['main', {type:'ai_embedding', displayName:'Embedding',required:true,maxConnections:1}] : ['main'] }}`,
		outputs: ['main'],
		properties: [
			{
				displayName: 'Operation',
				name: 'mode',
				type: 'options',
				noDataExpression: true,
				default: 'upsert',
				options: [
					{ name: 'Create Table and Text Index', value: 'create' },
					{ name: 'Create Vector Index', value: 'index' },
					{ name: 'Delete Document', value: 'delete' },
					{ name: 'Get Document', value: 'get' },
					{ name: 'Get Passage Context', value: 'context' },
					{ name: 'Insert or Replace Document', value: 'upsert' },
				],
			},
			tableField,
			{
				displayName: 'Use Embeddings',
				name: 'useEmbeddings',
				type: 'boolean',
				default: false,
				noDataExpression: true,
				displayOptions: { show: { mode: writes } },
			},
			{ ...modelField, displayOptions: modelOptions },
			{ ...dimensionsField, displayOptions: modelOptions },
			{ ...modelField, displayOptions: buildOptions },
			{ ...dimensionsField, displayOptions: buildOptions },
			{ ...idField, displayOptions: { hide: { mode: ['create', 'index'] } } },
			{
				displayName: 'Content',
				name: 'content',
				type: 'options',
				options: [
					{ name: 'Text', value: 'text' },
					{ name: 'Ordered Chunks', value: 'chunks' },
				],
				default: 'text',
				noDataExpression: true,
				displayOptions: { show: { mode: ['upsert'] } },
			},
			{ ...textField, displayOptions: { show: { mode: ['upsert'], content: ['text'] } } },
			{
				displayName: 'Chunks',
				name: 'chunks',
				type: 'json',
				default: '={{ $json.chunks }}',
				required: true,
				displayOptions: { show: { mode: ['upsert'], content: ['chunks'] } },
			},
			{ ...metadataField, displayOptions: { show: { mode: ['upsert'] } } },
			{
				displayName: 'Expected Version',
				name: 'expectedVersion',
				type: 'string',
				default: '',
				description:
					'Leave empty for an unconditional replacement. Set the version from Get Document to reject concurrent edits.',
				displayOptions: { show: { mode: ['upsert'] } },
			},
			{
				displayName: 'Version',
				name: 'version',
				type: 'string',
				default: '={{ $json.metadata.version }}',
				required: true,
				displayOptions: { show: { mode: ['context'] } },
			},
			{
				displayName: 'Passage Index',
				name: 'around',
				type: 'number',
				default: '={{ $json.metadata.chunkIndex }}',
				typeOptions: { minValue: 0 },
				displayOptions: { show: { mode: ['context'] } },
			},
			{
				displayName: 'Before',
				name: 'before',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 0 },
				displayOptions: { show: { mode: ['context'] } },
			},
			{
				displayName: 'After',
				name: 'after',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 0 },
				displayOptions: { show: { mode: ['context'] } },
			},
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let mode = this.getNodeParameter('mode', 0)
		let table = stringField(this, 'table')

		using linked = linkOperation(this)
		let { signal } = linked

		using driver = await connect(this, signal)
		await using client = new QueryClient(driver)

		if (mode === 'index') {
			await using store = new DocumentStore(client, {
				table,
				embedding: await embeddingModel(this),
			})

			await store.createVectorIndex(signal)

			return [[{ json: { table }, pairedItem: { item: 0 } }]]
		}

		let semantic =
			(mode === 'create' || mode === 'upsert') &&
			this.getNodeParameter('useEmbeddings', 0, false)

		await using store = new DocumentStore(client, {
			table,
			...(semantic ? { embedding: await embeddingModel(this) } : {}),
		})

		if (mode === 'create') {
			await store.create(signal)

			return [[{ json: { table }, pairedItem: { item: 0 } }]]
		}

		let output: INodeExecutionData[] = []

		// Repeated IDs in a batch must see earlier writes in input order.
		/* oxlint-disable no-await-in-loop */
		for (let i = 0; i < this.getInputData().length; i++) {
			let id = stringField(this, 'id', i)
			let pairedItem = { item: i }

			if (mode === 'get') {
				let doc = await store.get(id, signal)

				if (doc) {
					output.push({ json: { ...doc }, pairedItem })
				}
			} else if (mode === 'context') {
				let version = stringField(this, 'version', i)

				let chunks = await store.getChunks(
					{
						id,
						version,
						around: this.getNodeParameter('around', i) as number,
						before: this.getNodeParameter('before', i) as number,
						after: this.getNodeParameter('after', i) as number,
					},
					signal
				)

				output.push({ json: { id, version, chunks }, pairedItem })
			} else if (mode === 'delete') {
				let deleted = await store.delete(id, signal)

				output.push({ json: { id, deleted }, pairedItem })
			} else if (mode === 'upsert') {
				let expectedVersion = this.getNodeParameter('expectedVersion', i, '')

				if (typeof expectedVersion !== 'string') {
					throw new TypeError('Expected Version must be a string.')
				}

				let metadata = objectField(this, 'metadata', i) as Record<string, JsonData>
				let content =
					this.getNodeParameter('content', i) === 'chunks'
						? { chunks: jsonField(this, 'chunks', i) as string[] }
						: { text: stringField(this, 'text', i) }
				let doc = { id, ...content, metadata }

				let written = await store.add(
					expectedVersion ? { ...doc, expectedVersion } : doc,
					signal
				)

				output.push({ json: { id, ...written }, pairedItem })
			} else {
				throw new Error('Unsupported document operation.')
			}
		}
		/* oxlint-enable no-await-in-loop */

		return [output]
	}
}
