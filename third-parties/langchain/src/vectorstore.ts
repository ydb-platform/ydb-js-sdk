import { Driver, type DriverOptions, kRegisterLibrary } from '@ydbjs/core'
import { loggers } from '@ydbjs/debug'
import { identifier } from '@ydbjs/query'
import { QueryClient } from '@ydbjs/query/client'
import { Uint64 } from '@ydbjs/value/primitive'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import { VectorStore } from '@langchain/core/vectorstores'
import type { Callbacks } from '@langchain/core/callbacks/manager'
import { Document, type DocumentInterface } from '@langchain/core/documents'

import pkg from '../package.json' with { type: 'json' }

import { escJsonPathKey, vectorToBytes } from './encoding.js'
import {
	YDBVectorStoreArgumentError,
	YDBVectorStoreConfigError,
	YDBVectorStoreOperationError,
} from './errors.js'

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
 * Maps each strategy to its `WITH` clause fragment for `vector_kmeans_tree`
 * index DDL. `Record` enforces exhaustiveness at compile time — a new strategy
 * added to {@link YDBSearchStrategy} must be added here too.
 */
let INDEX_STRATEGY_DDL: Record<YDBSearchStrategyType, string> = {
	CosineSimilarity: "similarity = 'cosine'",
	InnerProductSimilarity: "similarity = 'inner_product'",
	CosineDistance: "distance = 'cosine'",
	EuclideanDistance: "distance = 'euclidean'",
	ManhattanDistance: "distance = 'manhattan'",
}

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
	/**
	 * Vector similarity/distance function used in KNN search.
	 * Defaults to `YDBSearchStrategy.CosineSimilarity`.
	 * See {@link YDBSearchStrategy} for the full list and sort-order semantics.
	 */
	strategy?: YDBSearchStrategyType
	/**
	 * Drop the table before the store's first lazy initialization. A confirmed
	 * drop is consumed even if creating the table subsequently fails. Defaults to `false`.
	 */
	dropExistingTable?: boolean
	/**
	 * Number of documents flushed per `UPSERT` batch in {@link YDBVectorStore.addVectors}.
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

/**
 * Pass either a pre-built Driver (you manage its lifecycle) or a connection
 * string (the store creates and owns the Driver; `await store.close()` when done).
 */
export type YDBVectorStoreDriverOptions =
	| {
			/** A ready-to-use Driver instance from `@ydbjs/core`. */
			driver: Driver
			connectionString?: never
			driverOptions?: never
	  }
	| {
			/**
			 * YDB connection string, e.g. `"grpc://localhost:2136/local"`.
			 * The store creates a Driver internally; `await store.close()` to release it.
			 */
			connectionString: string
			/** Additional Driver options (auth, TLS, …). */
			driverOptions?: DriverOptions
			driver?: never
	  }

export type YDBVectorStoreConfig = YDBVectorStoreBaseConfig &
	YDBVectorStoreIndexOptions &
	YDBVectorStoreDriverOptions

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

/** Reuse the application QueryClient and its session pool. The application owns the client. */
export type YDBVectorStoreQueryClientConfig = YDBVectorStoreBaseConfig &
	YDBVectorStoreIndexOptions & {
		queryClient: QueryClient
		driver?: never
		connectionString?: never
		driverOptions?: never
	}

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
 * - Cannot be used together with `indexEnabled: true` — the vector index
 *   does not support pre-filtering.
 */
export type YDBFilter = Record<string, string>

/** IDs supplied by LangChain indexing take precedence over each document's id. */
export interface YDBVectorStoreAddOptions {
	ids?: string[]
}

/**
 * Parameters for {@link YDBVectorStore.delete}. `deleteAll: true` truncates the
 * table; otherwise rows matching `ids` are removed. Empty/omitted `ids` is a
 * no-op.
 */
export type YDBVectorStoreDeleteParams = {
	ids?: string[]
	deleteAll?: boolean
}

function quotedName(name: string): string {
	return identifier(name).toString()
}

function assertSameLength(nameA: string, lenA: number, nameB: string, lenB: number): void {
	if (lenA !== lenB) {
		throw new YDBVectorStoreArgumentError(
			`${nameA}.length (${lenA}) must equal ${nameB}.length (${lenB}).`
		)
	}
}

function explicitIds(ids: string[] | undefined, documentCount: number): string[] | undefined {
	if (ids === undefined) return undefined
	if (!Array.isArray(ids)) {
		throw new YDBVectorStoreArgumentError('ids must be an array of non-empty strings.')
	}
	assertSameLength('ids', ids.length, 'documents', documentCount)
	return Array.from(ids, (id) => {
		if (typeof id !== 'string' || id.length === 0) {
			throw new YDBVectorStoreArgumentError('ids must be an array of non-empty strings.')
		}
		return id
	})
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

/**
 * Resolved snapshot of {@link YDBVectorStoreIndexOptions} with defaults applied
 * and tuning values validated. Fields are always populated; when the index is
 * disabled they hold defaults that are never read (callers gate on `enabled`).
 */
class YDBVectorIndexConfig {
	readonly enabled: boolean
	readonly name: string
	readonly levels: number
	readonly clusters: number
	readonly vectorDimension: number | undefined
	readonly treeSearchTopSize: number

	constructor(opts: YDBVectorStoreIndexOptions) {
		if (opts.indexEnabled) {
			this.enabled = true
			this.name = quotedName(opts.indexName ?? 'langchain_vector_index')
			this.levels = opts.indexConfigLevels ?? 2
			this.clusters = opts.indexConfigClusters ?? 128
			this.vectorDimension = opts.indexVectorDimension
			this.treeSearchTopSize = opts.indexTreeSearchTopSize ?? 1

			assertPositiveInteger('indexVectorDimension', this.vectorDimension)
			assertPositiveInteger('indexConfigLevels', this.levels)
			assertPositiveInteger('indexConfigClusters', this.clusters)
			assertPositiveInteger('indexTreeSearchTopSize', this.treeSearchTopSize)
		} else {
			this.enabled = false
			this.name = 'langchain_vector_index'
			this.levels = 2
			this.clusters = 128
			this.vectorDimension = undefined
			this.treeSearchTopSize = 1
		}
	}

	/** Type-narrowing guard. After `if (cfg.isEnabled())`, `vectorDimension` is `number`. */
	isEnabled(): this is YDBVectorIndexConfig & { vectorDimension: number } {
		return this.enabled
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

	#client: QueryClient
	#ownsClient = true
	#ownedDriver?: Driver
	#tableReady: Promise<void> | undefined
	#pendingDrop: Promise<void> | undefined

	#table: string
	#columnMap: YDBColumnMap

	#strategy: YDBSearchStrategyType

	#batchSize: number

	#indexConfig: YDBVectorIndexConfig

	#dropExistingTable: boolean

	#closing?: Promise<void>

	override _vectorstoreType(): string {
		return 'ydb'
	}

	constructor(
		embeddings: EmbeddingsInterface,
		config: YDBVectorStoreConfig | YDBVectorStoreQueryClientConfig
	) {
		super(embeddings, config)

		this.#table = quotedName(config.table ?? 'langchain_vectors')
		this.#columnMap = {
			id: quotedName(config.columnMap?.id ?? 'id'),
			document: quotedName(config.columnMap?.document ?? 'document'),
			embedding: quotedName(config.columnMap?.embedding ?? 'embedding'),
			metadata: quotedName(config.columnMap?.metadata ?? 'metadata'),
		}

		this.#strategy = config.strategy ?? YDBSearchStrategy.CosineSimilarity
		// The UDF name and index strategy are embedded in YQL.
		if (!Object.hasOwn(INDEX_STRATEGY_DDL, this.#strategy)) {
			throw new YDBVectorStoreConfigError(
				`Unknown search strategy: "${this.#strategy}". Valid values: ${Object.keys(INDEX_STRATEGY_DDL).join(', ')}.`
			)
		}

		this.#batchSize = config.batchSize ?? 32
		assertPositiveInteger('batchSize', this.#batchSize)

		this.#indexConfig = new YDBVectorIndexConfig(config)

		if (
			config.dropExistingTable !== undefined &&
			typeof config.dropExistingTable !== 'boolean'
		) {
			throw new YDBVectorStoreConfigError('dropExistingTable must be a boolean.')
		}
		this.#dropExistingTable = config.dropExistingTable ?? false

		if ('driver' in config && config.driver !== undefined) {
			this.#client = new QueryClient(config.driver)
		} else if ('connectionString' in config && config.connectionString) {
			this.#ownedDriver = new Driver(config.connectionString, config.driverOptions)
			this.#client = new QueryClient(this.#ownedDriver)
		} else if ('queryClient' in config && config.queryClient) {
			if (config.driverOptions !== undefined || config.connectionString !== undefined) {
				throw new YDBVectorStoreConfigError(
					'Pass the borrowed queryClient without connection options.'
				)
			}
			this.#client = config.queryClient
			this.#ownsClient = false
		} else {
			throw new YDBVectorStoreConfigError(
				'Either `driver` or a non-empty `connectionString` must be provided. To borrow an existing pool, pass `queryClient`.'
			)
		}
		// A borrowed driver can be from a different installed copy of core.
		this.#client.driver[kRegisterLibrary]?.('@ydbjs/langchain', pkg.version)
	}

	// Similarity strategies sort highest-first; distance strategies lowest-first.
	get #sortOrder(): 'ASC' | 'DESC' {
		return this.#strategy.endsWith('Similarity') ? 'DESC' : 'ASC'
	}

	#assertOpen(): void {
		if (this.#closing) {
			throw new YDBVectorStoreOperationError('Store is closed.')
		}
	}

	async #ensureTable(): Promise<void> {
		this.#assertOpen()
		if (this.#pendingDrop) {
			await this.#pendingDrop
			return this.#ensureTable()
		}
		this.#tableReady ??= Promise.resolve()
			.then(() => this.#runInit())
			.catch((error: unknown) => {
				// CREATE IF NOT EXISTS is safe to repeat. An unconfirmed DROP stays failed.
				if (!this.#dropExistingTable) this.#tableReady = undefined
				throw error
			})
		await this.#tableReady
	}

	async #runInit(): Promise<void> {
		let { id, document, embedding, metadata } = this.#columnMap
		if (this.#dropExistingTable) {
			await this.#dropTable()
			this.#dropExistingTable = false
		}
		await this.#client.retrySession((session) =>
			session.execute(`CREATE TABLE IF NOT EXISTS ${this.#table} (
				${id} Utf8, ${document} Utf8, ${embedding} String, ${metadata} Json,
				PRIMARY KEY (${id})
			)`)
		)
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
	 * @param options - Optional IDs in document order, taking precedence over Document.id.
	 * @returns The ID of every inserted/updated document (same order as input).
	 */
	async addVectors(
		vectors: (number[] | Float32Array)[],
		documents: Document[],
		options?: YDBVectorStoreAddOptions
	): Promise<string[]> {
		assertSameLength('vectors', vectors.length, 'documents', documents.length)
		let ids =
			explicitIds(options?.ids, documents.length) ??
			documents.map((doc) => doc.id ?? crypto.randomUUID())

		if (vectors.length === 0) return []

		this.#assertOpen()

		let { id, document, embedding, metadata } = this.#columnMap
		let text = `UPSERT INTO ${this.#table} (${id}, ${document}, ${embedding}, ${metadata})
			SELECT id, document, embedding, CAST(metadata AS Json) FROM AS_TABLE($batch)`

		for (let i = 0; i < vectors.length; i += this.#batchSize) {
			let batch = documents.slice(i, i + this.#batchSize).map((d, j) => {
				return {
					id: ids[i + j]!,
					document: d.pageContent,
					metadata: JSON.stringify(d.metadata ?? {}),
					embedding: vectorToBytes(vectors[i + j]!),
				}
			})

			// oxlint-disable-next-line no-await-in-loop -- The first batch is captured before table setup.
			if (i === 0) await this.#ensureTable()
			// Batches are sent sequentially to avoid overwhelming the server.
			// oxlint-disable-next-line no-await-in-loop
			await this.#client.retrySession((session) => session.execute(text, { batch }))
		}

		return ids
	}

	/**
	 * Embed and store documents.
	 *
	 * Embeds each document's `pageContent` with the configured embeddings model,
	 * then delegates to {@link addVectors}. Each YDB write batch commits separately.
	 * Supply stable IDs when retrying a call after a partial write.
	 *
	 * @param documents - Documents to embed and store.
	 * @param options - Optional IDs in document order, taking precedence over Document.id.
	 * @returns The ID of every inserted/updated document (same order as input).
	 */
	async addDocuments(
		documents: Document[],
		options?: YDBVectorStoreAddOptions
	): Promise<string[]> {
		let ids = explicitIds(options?.ids, documents.length)
		if (this.#closing && documents.length === 0) return []
		this.#assertOpen()

		let texts = documents.map((d) => d.pageContent)
		let vectors = await this.embeddings.embedDocuments(texts)
		return ids === undefined
			? this.addVectors(vectors, documents)
			: this.addVectors(vectors, documents, { ids })
	}

	override async similaritySearch(
		query: string,
		k?: number,
		filter?: this['FilterType'],
		callbacks?: Callbacks
	): Promise<DocumentInterface[]> {
		this.#assertOpen()
		return super.similaritySearch(query, k, filter, callbacks)
	}

	override async similaritySearchWithScore(
		query: string,
		k?: number,
		filter?: this['FilterType'],
		callbacks?: Callbacks
	): Promise<[DocumentInterface, number][]> {
		this.#assertOpen()
		return super.similaritySearchWithScore(query, k, filter, callbacks)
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
		query: number[] | Float32Array,
		k: number,
		filter?: this['FilterType']
	): Promise<[Document, number][]> {
		assertNonNegativeInteger('k', k)
		this.#assertOpen()

		let { id, document, embedding, metadata } = this.#columnMap
		let entries = Object.entries(filter ?? {})
		if (entries.length && this.#indexConfig.enabled) {
			throw new YDBVectorStoreOperationError(
				'Cannot use metadata filter with vector index enabled.'
			)
		}

		let parameters: Record<string, Uint64 | Uint8Array | string> = {
			vector: vectorToBytes(query),
			k: new Uint64(BigInt(k)),
		}
		let conditions = entries.map(([key, value], i) => {
			parameters['filter' + i] = value
			return `JSON_VALUE(${metadata}, '$.${escJsonPathKey(key)}') = $filter${i}`
		})
		let index = this.#indexConfig
		let pragma = index.enabled
			? `PRAGMA ydb.KMeansTreeSearchTopSize = "${index.treeSearchTopSize}";`
			: ''
		let view = index.enabled ? ' VIEW ' + index.name : ''
		let where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''
		let text = `${pragma}
			SELECT ${id} AS id, ${document} AS document, ${metadata} AS metadata,
				Knn::${this.#strategy}(${embedding}, $vector) AS score
			FROM ${this.#table}${view}
			${where}
			ORDER BY score ${this.#sortOrder} LIMIT $k`

		type SearchResultRow = {
			id: string
			document: string
			metadata: string | Record<string, unknown> | null
			score: number
		}
		await this.#ensureTable()
		let { resultSets } = await this.#client.retrySession((session) =>
			session.execute<[SearchResultRow]>(text, parameters)
		)
		let rows = resultSets[0]?.rows ?? []

		return rows.map((row) => [
			new Document({
				id: row.id,
				pageContent: row.document,
				metadata:
					typeof row.metadata === 'string'
						? JSON.parse(row.metadata)
						: (row.metadata ?? {}),
			}),
			Number(row.score),
		])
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
		if (params.deleteAll !== undefined && typeof params.deleteAll !== 'boolean') {
			throw new YDBVectorStoreArgumentError('deleteAll must be a boolean.')
		}
		if (params.deleteAll === true) {
			await this.#ensureTable()
			await this.#client.retrySession((session) =>
				session.execute(`DELETE FROM ${this.#table}`)
			)
		} else if (params.ids && params.ids.length > 0) {
			let ids = params.ids.slice()
			await this.#ensureTable()
			await this.#client.retrySession((session) =>
				session.execute(`DELETE FROM ${this.#table} WHERE ${this.#columnMap.id} IN $ids`, {
					ids,
				})
			)
		}
	}

	/**
	 * Drop the backing YDB table (`DROP TABLE IF EXISTS`).
	 * All data is permanently deleted. The store can be reused after this call —
	 * the next operation re-creates the table (without re-dropping).
	 */
	async drop(): Promise<void> {
		this.#assertOpen()
		if (this.#pendingDrop) return this.#pendingDrop

		// An explicit drop may recover a failed initialization, or follow a CREATE already in flight.
		let previous = this.#tableReady ?? Promise.resolve()
		let dropping = previous.catch(() => {}).then(() => this.#dropTable())
		this.#pendingDrop = dropping
		try {
			await dropping
			this.#dropExistingTable = false
			this.#tableReady = undefined
		} catch (error) {
			// Reads and writes must see the failure until a caller explicitly requests another drop.
			this.#tableReady = dropping
			throw error
		} finally {
			this.#pendingDrop = undefined
		}
	}

	async #dropTable(): Promise<void> {
		await this.#client.retrySession((session) =>
			session.execute(`DROP TABLE IF EXISTS ${this.#table}`)
		)
	}

	/**
	 * Build a `vector_kmeans_tree` approximate nearest-neighbour index on the
	 * embedding column.
	 *
	 * **When to call:** after inserting the initial batch of documents and before
	 * the store goes into production.
	 *
	 * **Trade-off:** the index enables sub-linear search at the cost of recall.
	 * Tune `indexConfigLevels`, `indexConfigClusters`, and
	 * `indexTreeSearchTopSize` to balance speed vs. accuracy.
	 *
	 * Requires `indexEnabled: true` AND `indexVectorDimension` in the store config.
	 * Throws if the index already exists (re-building requires dropping first).
	 */
	async createVectorIndex(): Promise<void> {
		if (!this.#indexConfig.isEnabled()) {
			throw new YDBVectorStoreOperationError(
				'Cannot create vector index: indexEnabled is false in config.'
			)
		}
		await this.#ensureTable()

		let index = this.#indexConfig
		await this.#client.retrySession((session) =>
			session.execute(`ALTER TABLE ${this.#table}
				ADD INDEX ${index.name}
				GLOBAL USING vector_kmeans_tree
				ON (${this.#columnMap.embedding})
				WITH (
					${INDEX_STRATEGY_DDL[this.#strategy]},
					vector_type = 'float',
					vector_dimension=${index.vectorDimension},
					levels=${index.levels},
					clusters=${index.clusters}
				)`)
		)
	}

	/** Drain the session pool if the store created it, then close any owned driver. */
	close(): Promise<void> {
		if (this.#closing) return this.#closing
		if (!this.#ownsClient) return (this.#closing = Promise.resolve())

		this.#closing = Promise.resolve()
			.then(async () => {
				try {
					return await this.#client.close()
				} finally {
					this.#ownedDriver?.close()
				}
			})
			.catch((error: unknown) => {
				// In v6 a call made after cleanup has finished is a successful no-op.
				this.#closing = Promise.resolve()
				throw error
			})
		return this.#closing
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
		config: YDBVectorStoreConfig | YDBVectorStoreQueryClientConfig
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
		config: YDBVectorStoreConfig | YDBVectorStoreQueryClientConfig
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
		config:
			| YDBVectorStoreExistingTableConfig
			| (YDBVectorStoreQueryClientConfig & { table: string; dropExistingTable?: never })
	): YDBVectorStore {
		let store = new YDBVectorStore(embeddings, config)
		store.#markInitialized()
		return store
	}

	#markInitialized(): void {
		this.#tableReady = Promise.resolve()
	}
}
