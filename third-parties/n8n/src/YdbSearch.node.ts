import { Document } from '@langchain/core/documents'
import { abortable } from '@ydbjs/abortable'
import { type YDBFilter, YDBRetriever } from '@ydbjs/langchain'
import { type DocumentHit, DocumentStore, SearchCollection, jsonFilter } from '@ydbjs/search'
import { JsonType, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import type {
	IExecuteFunctions,
	INodeType,
	INodeTypeDescription,
	ISupplyDataFunctions,
} from 'n8n-workflow'

import { ydbMethods, ydbNode } from './connection.js'
import {
	type Lookup,
	dimensionsField,
	embeddingModel,
	embeddings,
	executeSearch,
	jsonField,
	modelField,
	objectField,
	queryField,
	searchFields,
	searchLimit,
	stringField,
	supplySearch,
	tableField,
} from './search.js'

let mapped = { show: { source: ['table'] } }
let vectorModes = ['knn', 'ann', 'hybrid']
let mappedVector = { show: { source: ['table'], searchMode: vectorModes } }
let indexed = { show: { source: ['table'], searchMode: ['ann', 'hybrid'] } }
let mappedHybrid = { show: { source: ['table'], searchMode: ['hybrid'] } }

function passage(hit: DocumentHit) {
	let { id, text, version, chunkIndex, metadata, score } = hit

	return new Document({
		id,
		pageContent: text,
		metadata: { ...metadata, chunkIndex, version, ...(score === undefined ? {} : { score }) },
	})
}

let lookup: Lookup = async (ctx, client, text, i, signal) => {
	let source = ctx.getNodeParameter('source', 0)
	let mode = ctx.getNodeParameter('searchMode', 0)

	if (mode !== 'fulltext' && mode !== 'knn' && mode !== 'ann' && mode !== 'hybrid') {
		throw new Error('Unsupported search mode.')
	}

	let table = stringField(ctx, 'table')
	let limit = searchLimit(ctx)
	let metadata = objectField(ctx, 'filter', i)
	let filtered = Object.keys(metadata).length > 0

	if (filtered && (source === 'documents' || mode === 'ann' || mode === 'hybrid')) {
		throw new Error('Metadata filters require a Vector Store or mapped table with KNN or BM25.')
	}

	if (source === 'vectorStore') {
		let common = { queryClient: client, table, k: limit }
		let filter = metadata as YDBFilter

		await using retriever = new YDBRetriever(
			mode === 'fulltext'
				? { ...common, mode, filter }
				: {
						...common,
						embeddings: await embeddings(ctx),
						embeddingModel: stringField(ctx, 'model'),
						...(mode === 'knn' ? { mode, filter } : { mode }),
					}
		)

		return await retriever.invoke(text, { signal })
	}

	if (source === 'documents') {
		if (mode === 'fulltext') {
			await using store = new DocumentStore(client, { table })

			return (await store.search({ text, limit }, signal)).map(passage)
		}

		await using store = new DocumentStore(client, {
			table,
			embedding: await embeddingModel(ctx),
		})

		return (await store.search({ text, limit, mode }, signal)).map(passage)
	}

	if (source !== 'table') {
		throw new Error('Unsupported search source.')
	}

	let metadataColumn = ctx.getNodeParameter('metadataColumn', 0, '')

	if (filtered && !metadataColumn) {
		throw new Error('Select a metadata column before filtering.')
	}

	let filters = filtered ? { filter: { metadata: jsonFilter(metadata as YDBFilter) } } : {}

	let fields = {
		id: ctx.getNodeParameter('keyType', 0) === 'Uint64' ? new Uint64Type() : new Utf8Type(),
		body: new Utf8Type(),
		...(metadataColumn ? { metadata: new JsonType() } : {}),
	}

	let columns = {
		id: stringField(ctx, 'keyColumn'),
		body: stringField(ctx, 'textColumn'),
		...(metadataColumn ? { metadata: stringField(ctx, 'metadataColumn') } : {}),
	}

	let lexical = {
		kind: 'fulltext',
		field: 'body',
		name: ctx.getNodeParameter('textIndex', 0, 'lexical') as string,
	} as const

	let definition = { table, columns, primaryKey: ['id'] as const }

	if (mode === 'fulltext') {
		await using rows = new SearchCollection(client, {
			...definition,
			fields,
			indexes: { lexical },
		})

		return (await rows.fulltext({ text, limit, ...filters }, signal)).map(record)
	}

	let model = ctx.getNodeParameter('model', 0, '')

	await using rows = new SearchCollection(client, {
		...definition,
		columns: { ...columns, embedding: stringField(ctx, 'vectorColumn') },
		fields: {
			...fields,
			embedding: {
				vector: Float32Vector,
				dimensions: ctx.getNodeParameter('dimensions', 0) as number,
				...(model ? { model: stringField(ctx, 'model') } : {}),
			},
		},
		indexes: {
			lexical,
			semantic: {
				kind: 'vector',
				field: 'embedding',
				name: ctx.getNodeParameter('vectorIndex', 0, 'semantic') as string,
				similarity: 'cosine',
			},
		},
	})

	let prepared =
		ctx.getNodeParameter('mode', 0) === 'load' && ctx.getNodeParameter('prepared', 0, false)

	signal.throwIfAborted()

	let vector = prepared
		? (jsonField(ctx, 'vector', i) as number[])
		: await abortable(signal, (await embeddings(ctx)).embedQuery(text))

	signal.throwIfAborted()

	if (mode === 'knn') {
		return (
			await rows.knn(
				{ field: 'embedding', similarity: 'cosine', vector, limit, ...filters },
				signal
			)
		).map(record)
	}

	if (mode === 'ann') {
		return (await rows.ann({ vector, limit }, signal)).map(record)
	}

	let weights = {
		text: ctx.getNodeParameter('textWeight', 0) as number,
		vector: ctx.getNodeParameter('vectorWeight', 0) as number,
	}

	return (
		await rows.hybrid({ text, vector, limit, fusion: { kind: 'rrf', weights } }, signal)
	).map(record)
}

function record(hit: {
	key: string | bigint
	fields: { body: string; metadata?: unknown }
	score?: number
}) {
	return new Document({
		id: String(hit.key),
		pageContent: hit.fields.body,
		metadata: {
			...(hit.fields.metadata as object),
			...(hit.score === undefined ? {} : { score: hit.score }),
		},
	})
}

export class YdbSearch implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/search.svg',
		name: 'ydbSearch',
		displayName: 'YDB Search',
		description: 'Search YDB by text, vector similarity or hybrid rank',
		group: ['transform'],
		defaults: { name: 'YDB Search' },
		inputs: `={{ (p => {
			const inputs = p.mode === 'load' ? ['main'] : []

			if (
				p.searchMode !== 'fulltext' &&
				!(p.source === 'table' && p.mode === 'load' && p.prepared)
			) {
				inputs.push({
					type: 'ai_embedding',
					displayName: 'Embedding',
					required: true,
					maxConnections: 1
				})
			}

			return inputs
		})($parameter) }}`,
		outputs: `={{ $parameter.mode === 'retriever' ? ['ai_retriever'] : $parameter.mode === 'retrieve-as-tool' ? ['ai_tool'] : ['main'] }}`,
		properties: [
			{
				displayName: 'Operation Mode',
				name: 'mode',
				type: 'options',
				default: 'load',
				noDataExpression: true,
				options: [
					{ name: 'Get Many', value: 'load' },
					{ name: 'As Retriever', value: 'retriever' },
					{ name: 'As Tool for AI Agent', value: 'retrieve-as-tool' },
				],
			},
			{
				displayName: 'Source',
				name: 'source',
				type: 'options',
				default: 'vectorStore',
				noDataExpression: true,
				options: [
					{ name: 'YDB Vector Store', value: 'vectorStore' },
					{ name: 'YDB Document Store', value: 'documents' },
					{ name: 'Mapped Table', value: 'table' },
				],
			},
			tableField,
			{
				displayName: 'Search Mode',
				name: 'searchMode',
				type: 'options',
				default: 'knn',
				noDataExpression: true,
				options: [
					{ name: 'Full-Text (BM25)', value: 'fulltext' },
					{ name: 'Exact Vector (KNN)', value: 'knn' },
					{ name: 'Approximate Vector (ANN)', value: 'ann' },
					{ name: 'Hybrid', value: 'hybrid' },
				],
			},
			{
				...queryField,
				displayOptions: { ...queryField.displayOptions, hide: { prepared: [true] } },
			},
			{
				...queryField,
				displayOptions: {
					show: { mode: ['load'], searchMode: ['hybrid'], prepared: [true] },
				},
			},
			...searchFields,
			{
				...modelField,
				required: false,
				displayOptions: { show: { searchMode: vectorModes } },
				description:
					'Use the ingestion model ID. Only leave empty for a mapped table without a model attribute.',
			},
			{
				...dimensionsField,
				displayOptions: {
					show: { source: ['documents', 'table'], searchMode: vectorModes },
				},
			},
			{
				displayName: 'Metadata Filter',
				name: 'filter',
				type: 'json',
				default: '{}',
				description: 'JSON object of metadata paths and string values',
				displayOptions: {
					show: { source: ['vectorStore', 'table'], searchMode: ['knn', 'fulltext'] },
				},
			},
			{
				displayName: 'Primary Key Column',
				name: 'keyColumn',
				type: 'string',
				default: 'id',
				required: true,
				noDataExpression: true,
				displayOptions: mapped,
			},
			{
				displayName: 'Key Type',
				name: 'keyType',
				type: 'options',
				options: [
					{ name: 'Utf8', value: 'Utf8' },
					{ name: 'Uint64', value: 'Uint64' },
				],
				default: 'Utf8',
				noDataExpression: true,
				displayOptions: mapped,
			},
			{
				displayName: 'Text Column',
				name: 'textColumn',
				type: 'string',
				default: 'text',
				required: true,
				noDataExpression: true,
				displayOptions: mapped,
			},
			{
				displayName: 'Metadata Column (Json)',
				name: 'metadataColumn',
				type: 'string',
				default: '',
				noDataExpression: true,
				displayOptions: mapped,
			},
			{
				displayName: 'Full-Text Index',
				name: 'textIndex',
				type: 'string',
				default: 'lexical',
				required: true,
				noDataExpression: true,
				displayOptions: { show: { source: ['table'], searchMode: ['fulltext', 'hybrid'] } },
			},
			{
				displayName: 'Vector Column',
				name: 'vectorColumn',
				type: 'string',
				default: 'embedding',
				required: true,
				noDataExpression: true,
				displayOptions: mappedVector,
			},
			{
				displayName: 'Vector Index',
				name: 'vectorIndex',
				type: 'string',
				default: 'semantic',
				required: true,
				noDataExpression: true,
				displayOptions: indexed,
			},
			{
				displayName: 'Text Weight',
				name: 'textWeight',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 0 },
				noDataExpression: true,
				displayOptions: mappedHybrid,
			},
			{
				displayName: 'Vector Weight',
				name: 'vectorWeight',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 0 },
				noDataExpression: true,
				displayOptions: mappedHybrid,
			},
			{
				displayName: 'Use Prepared Vector',
				name: 'prepared',
				type: 'boolean',
				default: false,
				noDataExpression: true,
				displayOptions: {
					show: { mode: ['load'], source: ['table'], searchMode: vectorModes },
				},
			},
			{
				displayName: 'Query Vector',
				name: 'vector',
				type: 'json',
				required: true,
				default: '={{ $json.vector }}',
				displayOptions: {
					show: {
						mode: ['load'],
						source: ['table'],
						searchMode: vectorModes,
						prepared: [true],
					},
				},
			},
		],
	}

	async execute(this: IExecuteFunctions) {
		let vectorOnly =
			this.getNodeParameter('source', 0) === 'table' &&
			this.getNodeParameter('prepared', 0, false) === true &&
			['knn', 'ann'].includes(stringField(this, 'searchMode'))

		return await executeSearch(this, lookup, vectorOnly)
	}

	async supplyData(this: ISupplyDataFunctions) {
		return supplySearch(this, lookup)
	}
}
