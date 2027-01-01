import type { Document } from '@langchain/core/documents'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import { RunnableLambda } from '@langchain/core/runnables'
import { DynamicTool } from '@langchain/core/tools'
import { QueryClient } from '@ydbjs/query'
import type { EmbeddingModel } from '@ydbjs/search'
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	ISupplyDataFunctions,
	SupplyData,
} from 'n8n-workflow'

import { connect, linkOperation } from './connection.js'

export type Context = IExecuteFunctions | ISupplyDataFunctions

export type Lookup = (
	ctx: Context,
	client: QueryClient,
	text: string,
	index: number,
	signal: AbortSignal
) => Promise<Document[]>

export let tableField: INodeProperties = {
	displayName: 'Table',
	name: 'table',
	type: 'string',
	required: true,
	default: '',
	placeholder: 'manuals',
	noDataExpression: true,
}

export let idField: INodeProperties = {
	displayName: 'Document ID',
	name: 'id',
	type: 'string',
	required: true,
	default: '={{ $json.id }}',
}

export let textField: INodeProperties = {
	displayName: 'Text',
	name: 'text',
	type: 'string',
	required: true,
	default: '={{ $json.text }}',
	typeOptions: { rows: 4 },
}

export let metadataField: INodeProperties = {
	displayName: 'Metadata',
	name: 'metadata',
	type: 'json',
	default: '{}',
}

export let dimensionsField: INodeProperties = {
	displayName: 'Dimensions',
	name: 'dimensions',
	type: 'number',
	default: 1536,
	typeOptions: { minValue: 1 },
	noDataExpression: true,
}

export let modelField: INodeProperties = {
	displayName: 'Embedding Model ID',
	name: 'model',
	type: 'string',
	default: '',
	required: true,
	noDataExpression: true,
	description: 'Stable model name and revision. Use the same ID for ingestion and search.',
}

export let queryField: INodeProperties = {
	displayName: 'Query',
	name: 'query',
	type: 'string',
	default: '={{ $json.query }}',
	required: true,
	displayOptions: { show: { mode: ['load'] } },
}

export let searchFields: INodeProperties[] = [
	{
		displayName: 'Limit',
		name: 'topK',
		type: 'number',
		default: 4,
		typeOptions: { minValue: 1, maxValue: 4096 },
		noDataExpression: true,
		displayOptions: { show: { mode: ['load', 'retrieve-as-tool', 'retriever'] } },
	},
	{
		displayName: 'Tool Name',
		name: 'toolName',
		type: 'string',
		default: 'search_documents',
		required: true,
		noDataExpression: true,
		displayOptions: { show: { mode: ['retrieve-as-tool'] } },
	},
	{
		displayName: 'Description',
		name: 'toolDescription',
		type: 'string',
		default: 'Search the knowledge base for relevant documents.',
		required: true,
		noDataExpression: true,
		displayOptions: { show: { mode: ['retrieve-as-tool'] } },
	},
]

export function stringField(ctx: Context, name: string, index = 0) {
	let value = ctx.getNodeParameter(name, index)

	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError(`Expected non-empty text for ${name}.`)
	}

	return value
}

export function jsonField(ctx: Context, name: string, index = 0): unknown {
	let value = ctx.getNodeParameter(name, index, {})

	return typeof value === 'string' ? JSON.parse(value) : value
}

export function objectField(ctx: Context, name: string, index = 0) {
	let value = jsonField(ctx, name, index)

	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`Expected a JSON object for ${name}.`)
	}

	return value as Record<string, unknown>
}

export function searchLimit(ctx: Context) {
	let limit = ctx.getNodeParameter('topK', 0) as number

	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) {
		throw new RangeError('Limit must be between 1 and 4096.')
	}

	return limit
}

export async function embeddings(ctx: Context) {
	let model = (await ctx.getInputConnectionData('ai_embedding', 0)) as EmbeddingsInterface

	if (typeof model?.embedQuery !== 'function' || typeof model.embedDocuments !== 'function') {
		throw new TypeError('Connect an Embeddings node.')
	}

	return model
}

export async function embeddingModel(ctx: Context): Promise<EmbeddingModel> {
	let model = stringField(ctx, 'model')
	let provider = await embeddings(ctx)

	return {
		model,
		dimensions: ctx.getNodeParameter('dimensions', 0) as number,
		embed: (texts) => provider.embedDocuments([...texts]),
		embedQuery: (text) => provider.embedQuery(text),
	}
}

function serialize({ id, pageContent, metadata }: Document): IDataObject {
	return { id, pageContent, metadata }
}

export async function executeSearch(
	ctx: IExecuteFunctions,
	lookup: Lookup,
	vectorOnly = false
): Promise<INodeExecutionData[][]> {
	let tool = ctx.getNodeParameter('mode', 0) === 'retrieve-as-tool'
	let items = ctx.getInputData()
	let result: INodeExecutionData[] = []

	using linked = linkOperation(ctx)
	let { signal } = linked

	using driver = await connect(ctx, signal)
	await using client = new QueryClient(driver)

	for (let [i, item] of items.entries()) {
		let query = tool ? item.json.input : vectorOnly ? '' : stringField(ctx, 'query', i)

		if (typeof query !== 'string' || (!vectorOnly && !query.trim())) {
			throw new TypeError('Expected a non-empty search query.')
		}

		// oxlint-disable-next-line no-await-in-loop
		let docs = await lookup(ctx, client, query, tool ? 0 : i, signal)

		if (tool) {
			result.push({ json: { response: docs.map(serialize) }, pairedItem: { item: i } })
		} else {
			for (let doc of docs) {
				result.push({ json: serialize(doc), pairedItem: { item: i } })
			}
		}
	}

	return [result]
}

export function supplySearch(ctx: ISupplyDataFunctions, lookup: Lookup): SupplyData {
	let run = async (text: string, signal?: AbortSignal) => {
		if (typeof text !== 'string' || !text.trim()) {
			throw new TypeError('Expected a non-empty search query.')
		}

		using linked = linkOperation(ctx, signal)
		using driver = await connect(ctx, linked.signal)
		await using client = new QueryClient(driver)

		return await lookup(ctx, client, text, 0, linked.signal)
	}

	let mode = ctx.getNodeParameter('mode', 0)

	if (mode === 'retriever') {
		return {
			response: RunnableLambda.from((query: string | { input: string }, config) =>
				run(typeof query === 'string' ? query : query.input, config?.signal)
			),
		}
	}

	if (mode !== 'retrieve-as-tool') {
		throw new Error('Select a retrieval mode to connect an AI node.')
	}

	return {
		response: new DynamicTool({
			name: stringField(ctx, 'toolName'),
			description: stringField(ctx, 'toolDescription'),
			func: async (text, _callbacks, config) =>
				JSON.stringify((await run(text, config?.signal)).map(serialize)),
		}),
	}
}
