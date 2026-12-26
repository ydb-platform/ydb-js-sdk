import { AsyncLocalStorage } from 'node:async_hooks'
import type { Abortable } from 'node:events'
import { abortable, linkSignals } from '@ydbjs/abortable'
import { loggers } from '@ydbjs/debug'
import { type QueryClient, identifier } from '@ydbjs/query'
import { type QueryClientHandle, type QueryClientSource, inQueryScope } from '@ydbjs/query/interop'
import { Float32Vector } from '@ydbjs/value/vector'
import type { Callbacks } from '@langchain/core/callbacks/manager'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import {
	type MaxMarginalRelevanceSearchOptions,
	VectorStore,
	VectorStoreRetriever,
	type VectorStoreRetrieverInput,
} from '@langchain/core/vectorstores'
import { type RunnableConfig, ensureConfig } from '@langchain/core/runnables'
import { Document } from '@langchain/core/documents'
import type { BaseRetriever, BaseRetrieverInput } from '@langchain/core/retrievers'

import { acquireClient } from './connection.js'
import { SearchRetriever } from './retriever.js'
import { DocumentSearch, metadataFilter, searchLayout } from './search.js'
import {
	YDBVectorStoreArgumentError,
	YDBVectorStoreConfigError,
	YDBVectorStoreOperationError,
} from './errors.js'

let storeType = 'ydb'
let cleanupLogger = loggers.error.extend('langchain')

/**
 * KNN search strategy passed to the YDB `Knn::*` UDF.
 *
 * **Similarity strategies** (suffix `Similarity`) return higher values for
 * more similar vectors. Results are sorted **DESC** — the best match is first.
 *
 * **Distance strategies** (suffix `Distance`) return lower values for closer
 * vectors. Results are sorted **ASC** — the best match is first.
 *
 * | Strategy |
 * |---|
 * | `CosineDistance` |
 * | `CosineSimilarity` |
 * | `EuclideanDistance` |
 * | `ManhattanDistance` |
 * | `InnerProductSimilarity` |
 */
export const YDBSearchStrategy = {
	CosineDistance: 'CosineDistance',
	CosineSimilarity: 'CosineSimilarity',
	ManhattanDistance: 'ManhattanDistance',
	EuclideanDistance: 'EuclideanDistance',
	InnerProductSimilarity: 'InnerProductSimilarity',
} as const

export type YDBSearchStrategyType = (typeof YDBSearchStrategy)[keyof typeof YDBSearchStrategy]

/**
 * Mapping from logical field names to physical column names in the YDB table.
 * Override any field via `columnMap` in the store config when the table
 * schema uses non-default names.
 */
export interface YDBColumnMap {
	/** Primary key column — stores the document ID. Default: `"id"`. */
	id: string
	/** Column that holds the document text (`Utf8`). Default: `"document"`. */
	document: string
	/** Column that holds arbitrary document metadata as JSON. Default: `"metadata"`. */
	metadata: string
	/** Column that holds the packed `Float32` embedding bytes (`String`). Default: `"embedding"`. */
	embedding: string
}

/** Common options, independent of how the driver is provided. */
export interface YDBVectorStoreBaseConfig {
	/** YDB table name. Defaults to `"langchain_vectors"`. */
	table?: string
	/**
	 * Override individual column names when the table was not created by this
	 * store (e.g. you have an existing schema). Only the fields you specify are
	 * overridden — omitted fields keep their defaults.
	 */
	columnMap?: Partial<YDBColumnMap>
	/** BM25 index on the document text. Defaults to `langchain_fulltext_index`. */
	fullTextIndexName?: string
	/**
	 * Vector similarity/distance function used in KNN search.
	 * Defaults to `YDBSearchStrategy.CosineSimilarity`.
	 * See {@link YDBSearchStrategy} for the full list and sort-order semantics.
	 */
	strategy?: YDBSearchStrategyType
	/**
	 * Drop the table before the first write or schema setup. A confirmed
	 * drop is consumed even if creating the table subsequently fails. Defaults to `false`.
	 */
	dropExistingTable?: boolean
	/**
	 * Maximum documents per embedding request and `UPSERT` batch.
	 * Must be a positive integer. Defaults to `32`.
	 */
	batchSize?: number
}

/**
 * Vector-index options. When `indexEnabled` is omitted or `false`, the store
 * does exact KNN scans and the index-tuning fields are not accepted. When
 * `indexEnabled: true`, `indexVectorDimension` is required and the rest of the
 * `index*` fields become available.
 */
export type YDBVectorStoreIndexOptions =
	| {
			indexEnabled?: false
			indexName?: never
			indexVectorDimension?: never
			indexConfigLevels?: never
			indexConfigClusters?: never
			indexTreeSearchTopSize?: never
	  }
	| {
			/**
			 * Enable the `vector_kmeans_tree` approximate nearest-neighbour index.
			 * Call {@link YDBVectorStore.createVectorIndex} after inserting the
			 * initial batch of documents to build the index.
			 */
			indexEnabled: true
			/** Name of the vector index. Defaults to `"langchain_vector_index"`. */
			indexName?: string
			/**
			 * Number of dimensions in the embedding vectors. Required because
			 * YDB needs the size at index-build time. Get it from your embeddings
			 * model docs or via `(await embeddings.embedQuery('x')).length`.
			 */
			indexVectorDimension: number
			/**
			 * Number of tree levels in the k-means index. Recommended range: 1–3.
			 * Higher values improve recall at the cost of slower index build time.
			 * Defaults to `2`.
			 */
			indexConfigLevels?: number
			/**
			 * Number of k-means clusters per tree level. Recommended range: 64–512.
			 * Larger values yield finer partitions and better recall, but require
			 * more memory and a longer build. Defaults to `128`.
			 */
			indexConfigClusters?: number
			/**
			 * `KMeansTreeSearchTopSize` PRAGMA value — how many leaf clusters are
			 * visited during an indexed search. Higher values improve recall at the
			 * cost of latency. Defaults to `1`.
			 */
			indexTreeSearchTopSize?: number
	  }

/** The store closes only the query client and driver it creates. */
export type YDBVectorStoreDriverOptions = QueryClientSource

export type YDBVectorStoreConfig = YDBVectorStoreBaseConfig &
	YDBVectorStoreIndexOptions &
	YDBVectorStoreDriverOptions

export type YDBVectorStoreQueryClientConfig = Extract<
	YDBVectorStoreConfig,
	{ queryClient: QueryClient }
>

/**
 * Config for {@link YDBVectorStore.fromExistingTable}. Like
 * {@link YDBVectorStoreConfig} but `table` is required (connecting to "the
 * existing table" without naming it is almost always a footgun) and
 * `dropExistingTable` is forbidden (it would defeat the purpose).
 */
export type YDBVectorStoreExistingTableConfig = Omit<
	YDBVectorStoreBaseConfig,
	'table' | 'dropExistingTable'
> & {
	table: string
	dropExistingTable?: never
} & YDBVectorStoreIndexOptions &
	YDBVectorStoreDriverOptions

/**
 * Metadata filter for similarity search.
 *
 * Each key-value pair is translated to a
 * `JSON_VALUE(metadata, '$.key') = 'value'` condition. Keys are relative JSON paths:
 * `tenant.id` selects a nested field; `'"tenant.id"'` selects a literal dotted key.
 * Multiple entries are combined with `AND`.
 *
 * **Limitations:**
 * - Values must be strings (JSON scalars are compared as text).
 * - Supported by exact vector and full-text retrieval. ANN and hybrid reject filters.
 */
export type YDBFilter = Record<string, string>

/** IDs supplied here take precedence over document IDs. */
export interface YDBVectorStoreAddOptions extends Abortable {
	ids?: string[]
}

/**
 * Parameters for {@link YDBVectorStore.delete}. `deleteAll: true` truncates the
 * table; otherwise rows matching `ids` are removed. Empty/omitted `ids` is a
 * no-op.
 */
export type YDBVectorStoreDeleteParams = Abortable & {
	ids?: string[]
	deleteAll?: boolean
}

type NativeRetrieverOptions = BaseRetrieverInput & { k?: number } & (
		| { searchType: 'fulltext'; filter?: YDBFilter }
		| { searchType: 'hybrid'; filter?: never }
	)

function validateRetrieverOptions(options: { searchType?: string; searchKwargs?: unknown }) {
	let type = options?.searchType ?? 'similarity'
	if (!options || !['similarity', 'mmr', 'fulltext', 'hybrid'].includes(type)) {
		throw new YDBVectorStoreArgumentError(
			'Expected similarity, mmr, fulltext or hybrid searchType.'
		)
	}

	let allowed = ['searchType', 'k', 'filter', 'callbacks', 'metadata', 'tags', 'verbose']

	if (type === 'mmr') {
		allowed.push('searchKwargs')

		let kwargs = options.searchKwargs
		if (
			kwargs !== undefined &&
			(!kwargs ||
				typeof kwargs !== 'object' ||
				Object.keys(kwargs).some((key) => key !== 'lambda' && key !== 'fetchK'))
		) {
			throw new YDBVectorStoreArgumentError(
				'MMR searchKwargs accepts only fetchK and lambda.'
			)
		}
	}

	for (let name of Object.keys(options)) {
		if (!allowed.includes(name)) {
			throw new YDBVectorStoreArgumentError(`Unsupported retriever option "${name}".`)
		}
	}
}

function assertSameLength(nameA: string, lenA: number, nameB: string, lenB: number): void {
	if (lenA !== lenB) {
		throw new YDBVectorStoreArgumentError(
			`${nameA}.length (${lenA}) must equal ${nameB}.length (${lenB}).`
		)
	}
}

function validateIds(ids: string[]): void {
	if (!Array.isArray(ids)) {
		throw new YDBVectorStoreArgumentError('ids must be an array of non-empty strings.')
	}

	for (let id of ids) {
		if (typeof id !== 'string' || id.length === 0 || !id.isWellFormed()) {
			throw new YDBVectorStoreArgumentError('ids must be an array of non-empty strings.')
		}
	}
}

function documentIds(documents: Document[], options: YDBVectorStoreAddOptions, batchSize: number) {
	let ids =
		options.ids === undefined
			? documents.map(({ id }) => (id === undefined ? crypto.randomUUID() : id))
			: options.ids

	validateIds(ids)
	assertSameLength('ids', ids.length, 'documents', documents.length)

	let unique = new Set<string>()

	for (let i = 0; i < ids.length; i++) {
		if (i % batchSize === 0) {
			unique.clear()
		}

		let id = ids[i]!
		if (unique.has(id)) {
			throw new YDBVectorStoreArgumentError('Duplicate document ids in a batch.')
		}

		unique.add(id)
	}

	return options.ids === undefined ? ids : ids.slice()
}

function documentFields({ pageContent, metadata = {} }: Document) {
	if (typeof pageContent !== 'string' || !pageContent.isWellFormed()) {
		throw new YDBVectorStoreArgumentError('Expected a Unicode string for pageContent.')
	}

	if (
		!metadata ||
		typeof metadata !== 'object' ||
		(Object.getPrototypeOf(metadata) !== Object.prototype &&
			Object.getPrototypeOf(metadata) !== null) ||
		typeof metadata.toJSON === 'function'
	) {
		throw new YDBVectorStoreArgumentError('Expected a JSON object for document metadata.')
	}

	return { pageContent, metadata }
}

function assertPositiveInteger(option: string, value: number): void {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new YDBVectorStoreConfigError(`${option} must be a positive integer, got: ${value}.`)
	}
}

function assertNonNegativeInteger(name: string, value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new YDBVectorStoreArgumentError(
			`${name} must be a non-negative integer, got: ${value}.`
		)
	}
}

function indexDimension(opts: YDBVectorStoreIndexOptions) {
	if (opts.indexEnabled !== undefined && typeof opts.indexEnabled !== 'boolean') {
		throw new YDBVectorStoreConfigError('indexEnabled must be a boolean.')
	}

	if (opts.indexEnabled) {
		assertPositiveInteger('indexVectorDimension', opts.indexVectorDimension)
		assertPositiveInteger('indexConfigLevels', opts.indexConfigLevels ?? 2)
		assertPositiveInteger('indexConfigClusters', opts.indexConfigClusters ?? 128)

		return opts.indexVectorDimension
	}

	if (
		opts.indexName !== undefined ||
		opts.indexVectorDimension !== undefined ||
		opts.indexConfigLevels !== undefined ||
		opts.indexConfigClusters !== undefined ||
		opts.indexTreeSearchTopSize !== undefined
	) {
		throw new YDBVectorStoreConfigError('Vector index options require indexEnabled: true.')
	}

	return undefined
}

interface TableInitialization {
	promise: Promise<void>
	controller: AbortController | undefined
	waiters: number
}

let retrieverContext = new AsyncLocalStorage<{
	store: YDBVectorStore
	signal: AbortSignal | undefined
}>()

class YDBVectorStoreRetriever<T extends YDBVectorStore> extends VectorStoreRetriever<T> {
	override invoke(input: string, options?: RunnableConfig): Promise<Document[]> {
		let config = ensureConfig(options)
		return retrieverContext.run(
			{
				store: this.vectorStore,
				signal: config.signal,
			},
			() => {
				return super.invoke(input, config)
			}
		)
	}
}

/**
 * LangChain vector store backed by YDB. See the package README for usage examples.
 *
 * Embeddings are stored as packed little-endian `Float32` bytes in a `String` column and
 * searched with the built-in `Knn::*` UDFs.
 */
export class YDBVectorStore extends VectorStore {
	declare FilterType: YDBFilter

	#handle: QueryClientHandle
	#initialization: TableInitialization | undefined
	#pendingDrop: Promise<void> | undefined

	#table: string
	#search: DocumentSearch
	#dimension: number | undefined
	#batchSize: number
	#dropExistingTable: boolean

	#closing?: Promise<void>
	#active = 0
	#drain?: PromiseWithResolvers<void>

	override _vectorstoreType(): string {
		return storeType
	}

	constructor(embeddings: EmbeddingsInterface, config: YDBVectorStoreConfig) {
		super(embeddings, {})

		let table = config.table === undefined ? 'langchain_vectors' : config.table
		let layout = searchLayout({ ...config, table })

		this.#table = identifier(table).toString()
		this.#dimension = indexDimension(config)
		this.#batchSize = config.batchSize ?? 32
		assertPositiveInteger('batchSize', this.#batchSize)

		if (this.#batchSize > 4096) {
			throw new YDBVectorStoreConfigError('batchSize cannot exceed 4096.')
		}

		if (
			config.dropExistingTable !== undefined &&
			typeof config.dropExistingTable !== 'boolean'
		) {
			throw new YDBVectorStoreConfigError('dropExistingTable must be a boolean.')
		}

		this.#dropExistingTable = config.dropExistingTable ?? false

		this.#handle = acquireClient(config)
		this.#search = new DocumentSearch(this.#handle.client, layout)
	}

	#assertOpen(): void {
		if (this.#closing) {
			throw new YDBVectorStoreOperationError('Store is closed.')
		}
	}

	async #track<T>(start: () => Promise<T>): Promise<T> {
		this.#active++
		try {
			return await start()
		} finally {
			if (--this.#active === 0) this.#drain?.resolve()
		}
	}

	#run<T>(
		options: Abortable,
		action: (operation: { signal: AbortSignal }) => Promise<T>
	): Promise<T> {
		this.#assertOpen()

		let { client } = this.#handle
		if (inQueryScope(client)) {
			throw new YDBVectorStoreOperationError(
				'Use YDBVectorStore outside SQL callbacks on the same client.'
			)
		}
		if (client.closed) {
			client.signal.throwIfAborted()
			throw new YDBVectorStoreOperationError('Query client is closed.')
		}

		let context = retrieverContext.getStore()
		let inheritedSignal = context?.store === this ? context.signal : undefined
		return this.#track(async () => {
			using linked = linkSignals(client.signal, inheritedSignal, options.signal)
			linked.signal.throwIfAborted()
			return await action({ signal: linked.signal })
		})
	}

	async #ensureTable(operation: Abortable): Promise<void> {
		operation.signal?.throwIfAborted()
		if (this.#pendingDrop) {
			await abortable(operation.signal, this.#pendingDrop)
			return this.#ensureTable(operation)
		}
		let initialization = this.#initialization

		if (!initialization) {
			let controller = new AbortController()
			let current: TableInitialization = {
				controller,
				waiters: 0,
				promise: this.#track(() => this.#runInit({ signal: controller.signal })),
			}

			current.promise = current.promise.then(
				() => {
					current.controller = undefined
					return undefined
				},
				(error: unknown) => {
					current.controller = undefined

					// An unconfirmed DROP must not run again on the next read or write.
					if (!this.#dropExistingTable && this.#initialization === current) {
						this.#initialization = undefined
					}

					throw error
				}
			)
			this.#initialization = current
			initialization = current
		}

		initialization.waiters++

		try {
			await abortable(operation.signal, initialization.promise)
			operation.signal?.throwIfAborted()
		} finally {
			initialization.waiters--

			if (initialization.waiters === 0 && initialization.controller) {
				initialization.controller.abort(operation.signal?.reason)

				if (!this.#dropExistingTable && this.#initialization === initialization) {
					this.#initialization = undefined
				}
			}
		}
	}

	#ensureReadable(operation: Abortable) {
		if (this.#dropExistingTable && !this.#initialization && !this.#pendingDrop) {
			throw new YDBVectorStoreOperationError(
				'Write documents or explicitly drop the table before searching with dropExistingTable enabled.'
			)
		}

		return this.#ensureTable(operation)
	}

	async #runInit(operation: Abortable): Promise<void> {
		if (this.#dimension !== undefined) {
			this.#search.vectors(this.#dimension)
		}

		if (this.#dropExistingTable) {
			await this.#handle.client.retrySession(operation, (session) => {
				return session.execute(`DROP TABLE IF EXISTS ${this.#table}`)
			})

			this.#dropExistingTable = false
		}

		await this.#search.create(operation.signal)
	}

	/**
	 * Insert or replace documents using pre-computed embedding vectors.
	 *
	 * Uses `UPSERT` semantics: if a document with the same ID already exists it
	 * is overwritten, not duplicated.  Documents without an explicit `id` receive
	 * a random UUID.
	 *
	 * @param vectors - Embedding vectors, one per document (same order).
	 * @param documents - Documents to store.
	 * @returns The ID of every inserted/updated document (same order as input).
	 */
	async addVectors(
		vectors: ArrayLike<number>[],
		documents: Document[],
		options: YDBVectorStoreAddOptions = {}
	): Promise<string[]> {
		return this.#run(options, async (operation) => {
			assertSameLength('vectors', vectors.length, 'documents', documents.length)
			let ids = documentIds(documents, options, this.#batchSize)
			this.#validateDimensions(vectors)

			for (let i = 0; i < vectors.length; i += this.#batchSize) {
				// oxlint-disable-next-line no-await-in-loop
				await this.#writeBatch(
					vectors.slice(i, i + this.#batchSize),
					documents.slice(i, i + this.#batchSize).map(documentFields),
					ids.slice(i, i + this.#batchSize),
					operation
				)
			}

			return ids
		})
	}

	#validateDimensions(
		vectors: ArrayLike<number>[],
		dimension = this.#dimension
	): number | undefined {
		for (let vector of vectors) {
			let length = vector?.length

			if (typeof length !== 'number') {
				throw new YDBVectorStoreArgumentError(
					'Each vector must have an array-like numeric length.'
				)
			}

			if (!Number.isSafeInteger(length) || length < 1 || length > 16384) {
				throw new YDBVectorStoreArgumentError(
					'Vector dimension must be a positive integer up to 16384.'
				)
			}

			dimension ??= length

			if (length !== dimension) {
				throw new YDBVectorStoreArgumentError(
					`Expected a vector with ${dimension} dimensions, got ${length}.`
				)
			}

			for (let index = 0; index < length; index++) {
				if (
					!Number.isFinite(vector[index]) ||
					!Number.isFinite(Math.fround(vector[index]!))
				) {
					throw new YDBVectorStoreArgumentError(
						`Vector coordinate ${index} must be finite.`
					)
				}
			}
		}

		return dimension
	}

	async #writeBatch(
		vectors: ArrayLike<number>[],
		documents: Document[],
		ids: string[],
		operation: Abortable
	): Promise<void> {
		let rows = this.#search.vectors(vectors[0]!.length)
		let batch = documents.map((doc, i) => {
			let vector = vectors[i]!

			return {
				id: ids[i]!,
				document: doc.pageContent,
				metadata: doc.metadata,
				embedding:
					Array.isArray(vector) ||
					vector instanceof Float32Array ||
					vector instanceof Float64Array
						? vector
						: new Float32Vector(vector),
			}
		})

		let write = rows.prepareUpsert(batch)

		await this.#ensureTable(operation)
		await write(operation.signal)
	}

	/**
	 * Embed and upsert documents in batches of at most `batchSize`.
	 * Each batch commits separately; completed batches remain if a later batch fails.
	 * IDs are resolved once, before embedding. Supply stable IDs when retrying a failed call.
	 */
	async addDocuments(
		documents: Document[],
		options: YDBVectorStoreAddOptions = {}
	): Promise<string[]> {
		return this.#run(options, async (operation) => {
			let ids = documentIds(documents, options, this.#batchSize)
			let dimension = this.#dimension

			for (let i = 0; i < documents.length; i += this.#batchSize) {
				operation.signal?.throwIfAborted()
				let batch = documents.slice(i, i + this.#batchSize).map(documentFields)
				// oxlint-disable-next-line no-await-in-loop
				let vectors = await abortable(
					operation.signal,
					this.embeddings.embedDocuments(
						batch.map((doc) => {
							return doc.pageContent
						})
					)
				)
				assertSameLength('vectors', vectors.length, 'documents', batch.length)
				dimension = this.#validateDimensions(vectors, dimension)
				// oxlint-disable-next-line no-await-in-loop
				await this.#writeBatch(vectors, batch, ids.slice(i, i + this.#batchSize), operation)
			}

			return ids
		})
	}

	override async similaritySearch(
		query: string,
		k = 4,
		filter?: this['FilterType'],
		callbacks?: Callbacks
	): Promise<Document[]> {
		let results = await this.similaritySearchWithScore(query, k, filter, callbacks)

		return results.map(([document]) => {
			return document
		})
	}

	override async similaritySearchWithScore(
		query: string,
		k = 4,
		filter?: this['FilterType'],
		_callbacks?: Callbacks
	): Promise<[Document, number][]> {
		return this.#run({}, async (operation) => {
			assertNonNegativeInteger('k', k)

			if (k === 0) {
				return []
			}

			let conditions = this.#conditions(k, filter)
			let vector = await abortable(operation.signal, this.embeddings.embedQuery(query))

			return this.#searchVector(vector, k, conditions, operation)
		})
	}

	override async maxMarginalRelevanceSearch(
		query: string,
		options: MaxMarginalRelevanceSearchOptions<YDBFilter>,
		_callbacks?: Callbacks
	): Promise<Document[]> {
		return this.#run({}, async (operation) => {
			let { k, fetchK = Math.max(k, 20), lambda = 0.5, filter } = options
			if (
				!Number.isSafeInteger(k) ||
				!Number.isSafeInteger(fetchK) ||
				k < 1 ||
				k > fetchK ||
				fetchK > 256
			) {
				throw new YDBVectorStoreArgumentError('MMR requires 1 <= k <= fetchK <= 256.')
			}

			if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
				throw new YDBVectorStoreArgumentError('MMR requires lambda between 0 and 1.')
			}

			let conditions = this.#conditions(fetchK, filter)
			let coordinates = await abortable(operation.signal, this.embeddings.embedQuery(query))
			let vector = await this.#prepareVector(coordinates, operation)

			return this.#search.diverse(vector, conditions, { k, fetchK, lambda }, operation.signal)
		})
	}

	/**
	 * Find the `k` documents most similar to a pre-computed query vector.
	 *
	 * @param query - The query embedding vector.
	 * @param k - Maximum number of results to return.
	 * @param filter - Optional metadata filter (see {@link YDBFilter}).
	 *   Cannot be combined with `indexEnabled: true`.
	 * @returns Pairs of `[document, score]` sorted by the configured strategy:
	 *   descending for similarity strategies, ascending for distance strategies.
	 */
	async similaritySearchVectorWithScore(
		query: ArrayLike<number>,
		k: number,
		filter?: this['FilterType']
	): Promise<[Document, number][]> {
		return this.#run({}, (operation) => {
			assertNonNegativeInteger('k', k)
			if (k === 0) return Promise.resolve([])

			return this.#searchVector(query, k, this.#conditions(k, filter), operation)
		})
	}

	#conditions(k: number, filter: YDBFilter | undefined) {
		if (k > 4096) {
			throw new YDBVectorStoreArgumentError('k cannot exceed 4096.')
		}

		let conditions = metadataFilter(filter)
		if (conditions.filter && this.#dimension !== undefined) {
			throw new YDBVectorStoreOperationError(
				'Cannot use metadata filter with vector index enabled.'
			)
		}

		return conditions
	}

	async #searchVector(
		query: ArrayLike<number>,
		k: number,
		conditions: ReturnType<typeof metadataFilter>,
		operation: Abortable
	): Promise<[Document, number][]> {
		let vector = await this.#prepareVector(query, operation)

		return this.#search.similarity(
			vector,
			k,
			conditions,
			this.#dimension !== undefined,
			operation.signal
		)
	}

	async #prepareVector(query: ArrayLike<number>, operation: Abortable) {
		this.#validateDimensions([query])

		let vector = new Float32Vector(query)
		this.#search.vectors(vector.dimension)

		await this.#ensureReadable(operation)

		return vector
	}

	/**
	 * Delete documents from the store. With no matching params (both `ids` and
	 * `deleteAll` omitted, or `ids` is an empty array) it's a no-op — the table
	 * is not touched and not lazily created.
	 *
	 * @param params.ids - Delete only the documents with these IDs.
	 *   An empty array is treated as "nothing to delete".
	 * @param params.deleteAll - When `true`, truncate the entire table.
	 *   Takes precedence over `ids`.
	 */
	override async delete(params: YDBVectorStoreDeleteParams): Promise<void> {
		return this.#run(params, async (operation) => {
			if (params.deleteAll !== undefined && typeof params.deleteAll !== 'boolean') {
				throw new YDBVectorStoreArgumentError('deleteAll must be a boolean.')
			}
			if (params.ids !== undefined) {
				validateIds(params.ids)
			}
			if (params.deleteAll === true) {
				await this.#ensureTable(operation)

				await this.#handle.client.retrySession(operation, (session) => {
					return session.execute(`DELETE FROM ${this.#table}`)
				})
			} else if (params.ids && params.ids.length > 0) {
				if (params.ids.length > 4096) {
					throw new YDBVectorStoreArgumentError(
						'Cannot delete more than 4096 IDs at once.'
					)
				}

				let ids = params.ids.slice()
				await this.#ensureTable(operation)

				await this.#search.text.delete(ids, operation.signal)
			}
		})
	}

	/**
	 * Drop the backing YDB table (`DROP TABLE IF EXISTS`).
	 * All data is permanently deleted. The store can be reused after this call —
	 * the next operation re-creates the table (without re-dropping).
	 */
	async drop(options: Abortable = {}): Promise<void> {
		return this.#run(options, async (operation) => {
			if (this.#pendingDrop) return abortable(operation.signal, this.#pendingDrop)

			// Only an explicit drop can recover an unconfirmed schema change.
			let previous = this.#initialization?.promise ?? Promise.resolve()
			let dispatched = false
			let dropping = abortable(
				operation.signal,
				previous.catch(() => {})
			).then(() => {
				operation.signal?.throwIfAborted()
				dispatched = true
				return this.#handle.client.retrySession(operation, async (session) => {
					await session.execute(`DROP TABLE IF EXISTS ${this.#table}`)
				})
			})
			this.#pendingDrop = dropping
			try {
				await dropping
				this.#dropExistingTable = false
				this.#initialization = undefined
			} catch (error) {
				if (dispatched)
					this.#initialization = { promise: dropping, controller: undefined, waiters: 0 }
				throw error
			} finally {
				this.#pendingDrop = undefined
			}
		})
	}

	/**
	 * Build a `vector_kmeans_tree` approximate nearest-neighbour index on the
	 * embedding column.
	 *
	 * **When to call:** after inserting the initial batch of documents and before
	 * the store goes into production.
	 *
	 * **Trade-off:** the index can reduce search work at the cost of recall.
	 * Tune `indexConfigLevels`, `indexConfigClusters`, and
	 * `indexTreeSearchTopSize` to balance speed vs. accuracy.
	 *
	 * Requires `indexEnabled: true` AND `indexVectorDimension` in the store config.
	 * Throws if the index already exists (re-building requires dropping first).
	 */
	async createVectorIndex(options: Abortable = {}): Promise<void> {
		return this.#run(options, async (operation) => {
			if (this.#dimension === undefined) {
				throw new YDBVectorStoreOperationError(
					'Cannot create vector index: indexEnabled is false in config.'
				)
			}

			let rows = this.#search.vectors(this.#dimension)

			await this.#ensureTable(operation)
			await rows.createIndex('semantic', operation.signal)
		})
	}

	/** Build the BM25 index used by full-text and hybrid retrievers. */
	async createFullTextIndex(options: Abortable = {}): Promise<void> {
		return this.#run(options, async (operation) => {
			await this.#ensureTable(operation)
			await this.#search.text.createIndex('lexical', operation.signal)
		})
	}

	/** Drain this store's operations, then release only resources it owns. */
	close(): Promise<void> {
		return (this.#closing ??= this.#close())
	}

	async #close(): Promise<void> {
		if (this.#active) {
			this.#drain = Promise.withResolvers<void>()
			await this.#drain.promise
		}

		try {
			await this.#search[Symbol.asyncDispose]()
		} finally {
			await this.#handle.close()
		}
	}

	override asRetriever(options: NativeRetrieverOptions): BaseRetriever
	override asRetriever(
		kOrFields?: number | Partial<VectorStoreRetrieverInput<this>>,
		filter?: this['FilterType'],
		callbacks?: Callbacks,
		tags?: string[],
		metadata?: Record<string, unknown>,
		verbose?: boolean
	): VectorStoreRetriever<this>
	override asRetriever(
		kOrFields?: number | Partial<VectorStoreRetrieverInput<this>> | NativeRetrieverOptions,
		filter?: this['FilterType'],
		callbacks?: Callbacks,
		tags?: string[],
		metadata?: Record<string, unknown>,
		verbose?: boolean
	): BaseRetriever {
		if (typeof kOrFields !== 'number' && filter !== undefined) {
			throw new YDBVectorStoreArgumentError(
				'Pass filter in the retriever options or use asRetriever(k, filter).'
			)
		}

		if (typeof kOrFields === 'object') {
			validateRetrieverOptions(kOrFields)
		}

		if (
			typeof kOrFields === 'object' &&
			(kOrFields.searchType === 'fulltext' || kOrFields.searchType === 'hybrid')
		) {
			if (arguments.length > 1) {
				throw new YDBVectorStoreArgumentError(
					'Use one options object for fulltext and hybrid retrieval.'
				)
			}

			let { searchType, k = 4, filter: scoped, ...fields } = kOrFields

			if (!Number.isSafeInteger(k) || k < 1 || k > 4096) {
				throw new YDBVectorStoreArgumentError('k must be an integer between 1 and 4096.')
			}

			if (
				searchType === 'hybrid' &&
				(this.#dimension === undefined || scoped !== undefined)
			) {
				throw new YDBVectorStoreArgumentError(
					'Hybrid retrieval requires indexEnabled: true and does not support filters.'
				)
			}

			let conditions = metadataFilter(scoped)
			fields.tags = [...(fields.tags ?? []), storeType]

			return new SearchRetriever((text, signal) => {
				return this.#run({ signal }, async (operation) => {
					await this.#ensureReadable(operation)

					return this.#search.retrieve(
						searchType,
						text,
						k,
						conditions,
						this.embeddings,
						operation.signal
					)
				})
			}, fields)
		}

		let retriever = super.asRetriever(kOrFields, filter, callbacks, tags, metadata, verbose)

		if (retriever.filter !== undefined) {
			this.#conditions(retriever.k, retriever.filter)
			retriever.filter = Object.freeze({ ...retriever.filter })
		}

		if (retriever.searchType === 'mmr') {
			let searchKwargs = Object.freeze({ ...retriever.searchKwargs })
			return new YDBVectorStoreRetriever({ ...retriever, searchType: 'mmr', searchKwargs })
		}

		return new YDBVectorStoreRetriever({ ...retriever, searchType: 'similarity' })
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close()
	}

	/**
	 * Create a store, embed the provided texts, and insert them in one step.
	 *
	 * @param texts - Raw text strings to embed and store.
	 * @param metadatas - A single metadata object (applied to all texts) or one
	 *   object per text.
	 * @param embeddings - Embeddings model used to vectorise the texts.
	 * @param config - Store configuration (connection + table options).
	 * @returns A ready-to-use store containing the inserted documents.
	 */
	static override async fromTexts(
		texts: string[],
		metadatas: object | object[],
		embeddings: EmbeddingsInterface,
		config: YDBVectorStoreConfig
	): Promise<YDBVectorStore> {
		let docs = texts.map(
			(text, i) =>
				new Document({
					pageContent: text,
					metadata: Array.isArray(metadatas) ? metadatas[i] : metadatas,
				})
		)
		return YDBVectorStore.fromDocuments(docs, embeddings, config)
	}

	/**
	 * Create a store, embed the provided documents, and insert them in one step.
	 *
	 * @param docs - Documents to embed and store.
	 * @param embeddings - Embeddings model used to vectorise the document text.
	 * @param config - Store configuration (connection + table options).
	 * @returns A ready-to-use store containing the inserted documents.
	 */
	static override async fromDocuments(
		docs: Document[],
		embeddings: EmbeddingsInterface,
		config: YDBVectorStoreConfig
	): Promise<YDBVectorStore> {
		let store = new YDBVectorStore(embeddings, config)

		try {
			await store.addDocuments(docs)

			return store
		} catch (error) {
			try {
				await store.close()
			} catch {
				cleanupLogger.log(
					'Failed to dispose resources after vector store population failed'
				)
			}
			throw error
		}
	}

	/**
	 * Connect to an existing YDB table without running `CREATE TABLE`.
	 *
	 * Use this when the table was created by a previous store instance or by
	 * external tooling and you want to search or insert without re-initialising
	 * the schema. `columnMap`, `strategy`, and any index options must match how
	 * the table was originally created.
	 *
	 * @param embeddings - Embeddings model (must produce the same dimension as
	 *   the stored vectors).
	 * @param config - Store configuration. `table` is required;
	 *   `dropExistingTable` is forbidden — call the constructor if you need to
	 *   drop.
	 * @returns A store instance whose table-creation step is already marked done.
	 */
	static fromExistingTable(
		embeddings: EmbeddingsInterface,
		config: YDBVectorStoreExistingTableConfig
	): YDBVectorStore {
		if (!config.table || config.dropExistingTable !== undefined) {
			throw new YDBVectorStoreConfigError(
				'fromExistingTable requires a table and forbids dropExistingTable.'
			)
		}

		let store = new YDBVectorStore(embeddings, config)
		store.#initialization = { promise: Promise.resolve(), controller: undefined, waiters: 0 }

		return store
	}
}
