import { Document } from '@langchain/core/documents'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import { abortable, linkSignals } from '@ydbjs/abortable'
import type { QueryClient } from '@ydbjs/query'
import { inQueryScope } from '@ydbjs/query/interop'
import { type JsonData, type Metric, type Mmr, SearchCollection, jsonFilter } from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import { Json, JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import {
	YDBVectorStoreArgumentError,
	YDBVectorStoreConfigError,
	YDBVectorStoreOperationError,
} from './errors.js'
import type { YDBColumnMap, YDBFilter, YDBSearchStrategyType } from './vectorstore.js'

let metrics: Record<YDBSearchStrategyType, Metric> = {
	CosineSimilarity: { similarity: 'cosine' },
	InnerProductSimilarity: { similarity: 'inner_product' },
	CosineDistance: { distance: 'cosine' },
	EuclideanDistance: { distance: 'euclidean' },
	ManhattanDistance: { distance: 'manhattan' },
}

type LayoutInput = {
	embeddingModel?: string
	table: string
	columnMap?: Partial<YDBColumnMap>
	indexName?: string
	fullTextIndexName?: string
	indexTreeSearchTopSize?: number
	strategy?: YDBSearchStrategyType
	indexConfigLevels?: number
	indexConfigClusters?: number
	indexVectorDimension?: number
}

type Mode = 'knn' | 'ann' | 'fulltext' | 'hybrid'

let fields = ['document', 'metadata'] as const

export function searchLayout(config: LayoutInput) {
	let {
		table,
		embeddingModel,
		strategy = 'CosineSimilarity',
		indexName = 'langchain_vector_index',
		fullTextIndexName = 'langchain_fulltext_index',
		indexTreeSearchTopSize = 1,
		indexVectorDimension,
	} = config

	let columnMap = { id: 'id', document: 'document', metadata: 'metadata', embedding: 'embedding' }

	if (
		typeof table !== 'string' ||
		!table.trim() ||
		!table.isWellFormed() ||
		/\p{Cc}/u.test(table)
	) {
		throw new YDBVectorStoreConfigError('Expected a non-empty table name.')
	}

	if (
		embeddingModel !== undefined &&
		(typeof embeddingModel !== 'string' ||
			!embeddingModel.trim() ||
			!embeddingModel.isWellFormed())
	) {
		throw new YDBVectorStoreConfigError('Expected a non-empty embeddingModel ID.')
	}

	if (config.columnMap !== undefined) {
		let map = config.columnMap

		if (!map || typeof map !== 'object' || Array.isArray(map)) {
			throw new YDBVectorStoreConfigError('Expected a column map.')
		}

		for (let [field, name] of Object.entries(map)) {
			if (
				!Object.hasOwn(columnMap, field) ||
				typeof name !== 'string' ||
				!/^[a-zA-Z0-9_-]+$/.test(name) ||
				name.startsWith('__ydb_')
			) {
				throw new YDBVectorStoreConfigError(`Invalid column mapping for "${field}".`)
			}

			columnMap[field as keyof YDBColumnMap] = name
		}

		if (new Set(Object.values(columnMap)).size !== 4) {
			throw new YDBVectorStoreConfigError('Column names must be distinct.')
		}
	}

	if (typeof strategy !== 'string' || !Object.hasOwn(metrics, strategy)) {
		throw new YDBVectorStoreConfigError('Unknown search strategy.')
	}

	if (
		!Number.isSafeInteger(indexTreeSearchTopSize) ||
		indexTreeSearchTopSize < 1 ||
		indexTreeSearchTopSize > 4294967295
	) {
		throw new YDBVectorStoreConfigError(
			'indexTreeSearchTopSize must be a positive integer in the Uint32 range.'
		)
	}

	let names = [indexName, fullTextIndexName]
	if (
		indexName === fullTextIndexName ||
		names.some((name) => typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name))
	) {
		throw new YDBVectorStoreConfigError(
			'Expected distinct index names containing letters, digits and underscores.'
		)
	}

	return {
		table,
		columnMap,
		embeddingModel,
		metric: metrics[strategy],
		indexName,
		fullTextIndexName,
		searchTopSize: indexTreeSearchTopSize,
		indexVectorDimension,
		tree:
			indexVectorDimension === undefined
				? {}
				: {
						levels: config.indexConfigLevels ?? 2,
						clusters: config.indexConfigClusters ?? 128,
					},
	}
}

type Layout = ReturnType<typeof searchLayout>
type Conditions = ReturnType<typeof metadataFilter>

export function metadataFilter(filter: YDBFilter | undefined) {
	if (filter === undefined) return {}

	if (
		!filter ||
		typeof filter !== 'object' ||
		(Object.getPrototypeOf(filter) !== Object.prototype &&
			Object.getPrototypeOf(filter) !== null)
	) {
		throw new YDBVectorStoreArgumentError('Expected a metadata filter object.')
	}

	let keys = Reflect.ownKeys(filter)
	if (!keys.length) return {}

	// LangChain compares JSON scalars as text, including numeric metadata.
	let metadata: Record<string, { textEquals: string }> = Object.create(null)

	for (let path of keys) {
		let property = Object.getOwnPropertyDescriptor(filter, path)
		if (typeof path !== 'string' || !property?.enumerable || !('value' in property)) {
			throw new YDBVectorStoreArgumentError(
				'Expected enumerable string keys and data properties in a metadata filter.'
			)
		}

		if (!path || typeof property.value !== 'string') {
			throw new YDBVectorStoreArgumentError('Metadata filter values must be strings.')
		}

		metadata[path] = { textEquals: property.value }
	}

	return { filter: { metadata: jsonFilter(metadata) } }
}

function toDocument(hit: { key: string; fields: { document: string; metadata: JsonData | Json } }) {
	let {
		key: id,
		fields: { document: pageContent, metadata: stored },
	} = hit

	// Search returns SQL NULL as null and a present JSON null as a Json wrapper.
	let metadata = stored instanceof Json || stored === null ? {} : stored

	if (
		typeof id !== 'string' ||
		!id ||
		typeof pageContent !== 'string' ||
		typeof metadata !== 'object' ||
		Array.isArray(metadata)
	) {
		throw new YDBVectorStoreOperationError('Invalid LangChain document in YDB.')
	}

	return new Document({ id, pageContent, metadata })
}

// Reads accept nullable legacy metadata. A writer must never create a nullable column
// or send an Optional<Json> parameter to a required one.
type Access = 'read' | 'write'

function textDefinition(config: Layout, access: Access) {
	let { id, document, metadata } = config.columnMap

	return {
		table: config.table,
		primaryKey: ['id'],
		fields: {
			id: new Utf8Type(),
			document: new Utf8Type(),
			metadata: access === 'read' ? new OptionalType(new JsonType()) : new JsonType(),
		},
		columns: { id, document, metadata },
		indexes: {
			lexical: { kind: 'fulltext', field: 'document', name: config.fullTextIndexName },
		},
	} as const
}

function textRows(client: QueryClient, config: Layout) {
	return new SearchCollection(client, textDefinition(config, 'read'))
}

function vectorRows(client: QueryClient, config: Layout, dimensions: number, access: Access) {
	let text = textDefinition(config, access)

	return new SearchCollection(client, {
		...text,
		columns: config.columnMap,
		fields: {
			...text.fields,
			embedding: {
				vector: Float32Vector,
				dimensions,
				...(config.embeddingModel !== undefined && { model: config.embeddingModel }),
			},
		},
		indexes: {
			...text.indexes,
			semantic: {
				kind: 'vector',
				field: 'embedding',
				name: config.indexName,
				...config.metric,
				...config.tree,
			},
		},
	})
}

/** One LangChain document per row. Text-only readers never need the vector dimension. */
export class DocumentSearch implements AsyncDisposable {
	#client: QueryClient
	#layout: Layout
	#text: ReturnType<typeof textRows> | undefined
	#vectors: Partial<Record<Access, ReturnType<typeof vectorRows>>> = {}

	constructor(client: QueryClient, config: Layout) {
		this.#client = client
		this.#layout = config
	}

	reset() {
		this.#text?.[Symbol.dispose]()
		this.#text = undefined

		this.#vectors.read?.[Symbol.dispose]()
		this.#vectors.write?.[Symbol.dispose]()
		this.#vectors = {}
	}

	get text() {
		return (this.#text ??= textRows(this.#client, this.#layout))
	}

	vectorDimensions(afterDrop: boolean) {
		if (afterDrop) return this.#layout.indexVectorDimension

		return (
			this.#layout.indexVectorDimension ??
			this.#vectors.write?.definition.fields.embedding.dimensions ??
			this.#vectors.read?.definition.fields.embedding.dimensions
		)
	}

	vectors(dimensions: number, access: Access, afterDrop = false) {
		// A batch queued behind DROP must capture its values against the next table.
		let rows = afterDrop ? undefined : this.#vectors[access]
		let expected = this.vectorDimensions(afterDrop)

		if (expected !== undefined && expected !== dimensions) {
			throw new YDBVectorStoreArgumentError(
				`Expected a vector with ${expected} dimensions, got ${dimensions}.`
			)
		}

		return rows ?? vectorRows(this.#client, this.#layout, dimensions, access)
	}

	async validate(rows: ReturnType<typeof vectorRows>, signal?: AbortSignal) {
		let access: Access =
			rows.definition.fields.metadata instanceof OptionalType ? 'read' : 'write'
		let vectors = this.#vectors
		if (rows === vectors[access]) {
			return
		}

		// A local query vector or a failed batch cannot establish the table's dimensions.
		if (await rows.validateVectors(signal)) {
			vectors[access] ??= rows
		}
	}

	async #nearest(
		vector: Float32Vector,
		limit: number,
		conditions: Conditions,
		indexed: boolean,
		signal?: AbortSignal,
		mmr?: Mmr
	) {
		let rows = this.vectors(vector.dimension, 'read')
		await this.validate(rows, signal)

		let request = { vector, limit, fields, ...(mmr && { mmr }) }
		if (indexed) {
			if (conditions.filter) {
				throw new YDBVectorStoreArgumentError('ANN does not support metadata filters.')
			}

			return rows.indexes.semantic.search(
				{ ...request, searchTopSize: this.#layout.searchTopSize },
				signal
			)
		}

		return rows.knn(
			{ ...request, field: 'embedding', ...this.#layout.metric, ...conditions },
			signal
		)
	}

	async similarity(
		vector: Float32Vector,
		limit: number,
		conditions: Conditions,
		indexed: boolean,
		signal?: AbortSignal
	): Promise<[Document, number][]> {
		let hits = await this.#nearest(vector, limit, conditions, indexed, signal)

		return hits.map((hit) => [toDocument(hit), hit.score])
	}

	async diverse(
		vector: Float32Vector,
		conditions: Conditions,
		request: { k: number; fetchK: number; lambda: number },
		signal?: AbortSignal
	) {
		let indexed = this.#layout.indexVectorDimension !== undefined
		let { k, fetchK, lambda } = request
		let hits = await this.#nearest(vector, k, conditions, indexed, signal, { fetchK, lambda })

		return hits.map(toDocument)
	}

	async retrieve(
		mode: Mode,
		text: string,
		limit: number,
		conditions: Conditions,
		embeddings: Pick<EmbeddingsInterface, 'embedQuery'> | undefined,
		signal: AbortSignal
	) {
		if (inQueryScope(this.#client) || this.#client.closed) {
			throw new YDBVectorStoreOperationError(
				'Use an open query client outside SQL callbacks.'
			)
		}

		using linked = linkSignals(this.#client.signal, signal)
		let operation = linked.signal
		operation.throwIfAborted()

		if (mode === 'fulltext') {
			let hits = await this.text.indexes.lexical.search(
				{ text, limit, fields, ...conditions },
				operation
			)

			return hits.map(toDocument)
		}

		if (!embeddings || (mode !== 'knn' && conditions.filter)) {
			throw new YDBVectorStoreArgumentError(
				'Expected embeddings and a supported filter for this mode.'
			)
		}

		let coordinates = await abortable(operation, embeddings.embedQuery(text))
		operation.throwIfAborted()
		let vector = new Float32Vector(coordinates)

		if (mode === 'hybrid') {
			let rows = this.vectors(vector.dimension, 'read')
			await this.validate(rows, operation)

			let hits = await rows.hybrid(
				{
					text,
					vector,
					limit,
					fields,
					searchTopSize: this.#layout.searchTopSize,
				},
				operation
			)

			return hits.map(toDocument)
		}

		let hits = await this.#nearest(vector, limit, conditions, mode === 'ann', operation)

		return hits.map(toDocument)
	}

	async [Symbol.asyncDispose]() {
		await this.#text?.[Symbol.asyncDispose]()
		await this.#vectors.read?.[Symbol.asyncDispose]()
		await this.#vectors.write?.[Symbol.asyncDispose]()
	}
}
