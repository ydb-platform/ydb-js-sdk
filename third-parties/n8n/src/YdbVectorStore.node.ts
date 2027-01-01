import type { Document } from '@langchain/core/documents'
import type { BaseDocumentCompressor } from '@langchain/core/retrievers/document_compressors'
import { abortable } from '@ydbjs/abortable'
import { YDBVectorStore } from '@ydbjs/langchain'
import type { QueryClientSource } from '@ydbjs/query/interop'
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	ISupplyDataFunctions,
	SupplyData,
} from 'n8n-workflow'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'
import {
	type Context,
	type Lookup,
	dimensionsField,
	embeddings,
	executeSearch,
	idField,
	metadataField,
	modelField,
	objectField,
	queryField,
	searchFields,
	searchLimit,
	stringField,
	supplySearch,
	tableField,
	textField,
} from './search.js'

async function vectorStore(ctx: Context, source: QueryClientSource) {
	let indexEnabled =
		ctx.getNodeParameter('mode', 0) === 'index' ||
		ctx.getNodeParameter('indexed', 0, false) === true

	return new YDBVectorStore(await embeddings(ctx), {
		...source,
		table: stringField(ctx, 'table'),
		embeddingModel: stringField(ctx, 'model'),
		...(indexEnabled
			? {
					indexEnabled: true as const,
					indexVectorDimension: ctx.getNodeParameter('dimensions', 0) as number,
				}
			: { indexEnabled: false as const }),
	})
}

async function reranker(ctx: Context) {
	if (!ctx.getNodeParameter('rerank', 0, false)) {
		return
	}

	let compressor = (await ctx.getInputConnectionData('ai_reranker', 0)) as BaseDocumentCompressor

	if (typeof compressor?.compressDocuments !== 'function') {
		throw new Error('Connect a Reranker node.')
	}

	return compressor
}

let lookup: Lookup = async (ctx, queryClient, text, _index, signal) => {
	let k = searchLimit(ctx)
	let compressor = await reranker(ctx)

	await using store = await vectorStore(ctx, { queryClient })
	let docs = await store.asRetriever(k).invoke(text, { signal })

	if (!compressor || !docs.length) {
		return docs
	}

	signal.throwIfAborted()

	return await abortable(signal, compressor.compressDocuments(docs, text))
}

type Loader = { processItem(item: INodeExecutionData, index: number): Promise<Document[]> }

export class YdbVectorStore implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/vector-store.svg',
		name: 'ydbVectorStore',
		displayName: 'YDB Vector Store',
		description: 'Index, retrieve or delete documents with embeddings in YDB',
		group: ['transform'],
		defaults: { name: 'YDB Vector Store' },
		inputs: `={{ (p => {
			const inputs = [
				{ type: 'ai_embedding', displayName: 'Embedding', required: true, maxConnections: 1 }
			]

			if (!['retrieve', 'retrieve-as-tool'].includes(p.mode)) {
				inputs.unshift({ type: 'main' })
			}

			if (p.mode === 'insert' && p.loader) {
				inputs.push({
					type: 'ai_document',
					displayName: 'Document',
					required: true,
					maxConnections: 1
				})
			}

			if (['load', 'retrieve', 'retrieve-as-tool'].includes(p.mode) && p.rerank) {
				inputs.push({
					type: 'ai_reranker',
					displayName: 'Reranker',
					required: true,
					maxConnections: 1
				})
			}

			return inputs
		})($parameter) }}`,
		outputs: `={{ $parameter.mode === 'retrieve' ? ['ai_vectorStore'] : $parameter.mode === 'retrieve-as-tool' ? ['ai_tool'] : ['main'] }}`,
		properties: [
			{
				displayName: 'Operation Mode',
				name: 'mode',
				type: 'options',
				noDataExpression: true,
				default: 'load',
				options: [
					{ name: 'Insert or Update Documents', value: 'insert' },
					{ name: 'Delete by ID', value: 'delete' },
					{ name: 'Create Vector Index', value: 'index' },
					{ name: 'Create Full-Text Index', value: 'fulltext' },
					{ name: 'Get Many', value: 'load' },
					{
						name: 'Retrieve Documents (As Tool for AI Agent)',
						value: 'retrieve-as-tool',
					},
					{
						name: 'Retrieve Documents (As Vector Store for Chain/Tool)',
						value: 'retrieve',
					},
				],
			},
			tableField,
			modelField,
			queryField,
			...searchFields,
			{
				displayName: 'Use Vector Index',
				name: 'indexed',
				type: 'boolean',
				noDataExpression: true,
				default: false,
				displayOptions: {
					show: { mode: ['load', 'retrieve', 'retrieve-as-tool', 'insert'] },
				},
			},
			{ ...dimensionsField, displayOptions: { show: { mode: ['index'] } } },
			{ ...dimensionsField, displayOptions: { show: { indexed: [true] } } },
			{
				displayName: 'Rerank Results',
				name: 'rerank',
				type: 'boolean',
				default: false,
				noDataExpression: true,
				displayOptions: { show: { mode: ['load', 'retrieve', 'retrieve-as-tool'] } },
			},
			{ ...idField, displayOptions: { show: { mode: ['insert', 'delete'] } } },
			{
				displayName: 'Use Document Loader',
				name: 'loader',
				type: 'boolean',
				default: false,
				noDataExpression: true,
				displayOptions: { show: { mode: ['insert'] } },
			},
			{ ...textField, displayOptions: { show: { mode: ['insert'], loader: [false] } } },
			{ ...metadataField, displayOptions: { show: { mode: ['insert'], loader: [false] } } },
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let mode = this.getNodeParameter('mode', 0)

		if (mode === 'load' || mode === 'retrieve-as-tool') {
			return await executeSearch(this, lookup)
		}

		using linked = linkOperation(this)
		let { signal } = linked

		using driver = await connect(this, signal)
		await using store = await vectorStore(this, { driver })

		if (mode === 'index' || mode === 'fulltext') {
			if (mode === 'index') {
				await store.createVectorIndex({ signal })
			} else {
				await store.createFullTextIndex({ signal })
			}

			return [[{ json: { table: stringField(this, 'table') }, pairedItem: { item: 0 } }]]
		}

		let items = this.getInputData()
		let ids = items.map((_, i) => stringField(this, 'id', i))

		if (mode === 'delete') {
			await store.delete({ ids, signal })

			return [ids.map((id, item) => ({ json: { id }, pairedItem: { item } }))]
		}

		if (mode !== 'insert') {
			throw new Error('Unsupported vector store operation.')
		}

		if (!this.getNodeParameter('loader', 0, false)) {
			let docs = ids.map((id, i) => ({
				id,
				pageContent: stringField(this, 'text', i),
				metadata: objectField(this, 'metadata', i),
			}))

			await store.addDocuments(docs, { signal })

			return [docs.map((doc, item) => ({ json: doc, pairedItem: { item } }))]
		}

		let result: INodeExecutionData[] = []
		let loader = (await this.getInputConnectionData('ai_document', 0)) as Loader

		if (typeof loader?.processItem !== 'function') {
			throw new Error('Connect a Document Loader that supports individual input items.')
		}

		/* oxlint-disable no-await-in-loop */
		for (let [i, item] of items.entries()) {
			signal.throwIfAborted()

			let docs = await abortable(signal, loader.processItem(item, i))

			let written = await store.addDocuments(docs, {
				ids: docs.map((_, j) => JSON.stringify([ids[i], j])),
				signal,
			})

			for (let [j, doc] of docs.entries()) {
				result.push({
					json: { id: written[j]!, pageContent: doc.pageContent, metadata: doc.metadata },
					pairedItem: { item: i },
				})
			}
		}
		/* oxlint-enable no-await-in-loop */

		return [result]
	}

	async supplyData(this: ISupplyDataFunctions): Promise<SupplyData> {
		if (this.getNodeParameter('mode', 0) !== 'retrieve') {
			return supplySearch(this, lookup)
		}

		let compressor = await reranker(this)

		using startup = linkOperation(this)
		let driver = await connect(this, startup.signal)

		try {
			let store = await vectorStore(this, { driver })

			return {
				response: compressor ? { vectorStore: store, reranker: compressor } : store,
				closeFunction: async () => {
					try {
						await store.close()
					} finally {
						driver.close()
					}
				},
			}
		} catch (error) {
			driver.close()

			throw error
		}
	}
}
