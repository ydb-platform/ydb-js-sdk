import { AsyncLocalStorage } from 'node:async_hooks'

import type { Document } from '@langchain/core/documents'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import { BaseRetriever, type BaseRetrieverInput } from '@langchain/core/retrievers'
import { type RunnableConfig, ensureConfig } from '@langchain/core/runnables'
import type { QueryClientHandle, QueryClientSource } from '@ydbjs/query/interop'

import { acquireClient } from './connection.js'
import { YDBVectorStoreConfigError, YDBVectorStoreOperationError } from './errors.js'
import { DocumentSearch, metadataFilter, searchLayout } from './search.js'
import type { YDBColumnMap, YDBFilter, YDBSearchStrategyType } from './vectorstore.js'

type VectorQuery = {
	/** Stable embedding model ID used when storing the vectors. */
	embeddingModel?: string
	embeddings: Pick<EmbeddingsInterface, 'embedQuery'>
	strategy?: YDBSearchStrategyType
}

type IndexedQuery = VectorQuery & {
	indexName?: string
	indexTreeSearchTopSize?: number
	filter?: never
}

/** Read an existing LangChain table. Only vector modes need an embedding provider. */
export type YDBRetrieverConfig = QueryClientSource &
	BaseRetrieverInput & {
		/**
		 * Table path relative to the connected database (e.g. `search/knowledge`)
		 * or absolute (e.g. `/local/search/knowledge`).
		 */
		table: string
		columnMap?: Partial<YDBColumnMap>
		k?: number
	} & (
		| { mode: 'fulltext'; fullTextIndexName?: string; filter?: YDBFilter; embeddings?: never }
		| ({ mode: 'knn'; filter?: YDBFilter } & VectorQuery)
		| ({ mode: 'ann' } & IndexedQuery)
		| ({ mode: 'hybrid'; fullTextIndexName?: string } & IndexedQuery)
	)

let common = [
	'connectionString',
	'driverOptions',
	'driver',
	'queryClient',
	'sql',
	'table',
	'columnMap',
	'k',
	'mode',
	'callbacks',
	'tags',
	'metadata',
	'verbose',
]

let vector = ['embeddings', 'embeddingModel', 'strategy']
let indexed = [...vector, 'indexName', 'indexTreeSearchTopSize']

let modeOptions = {
	fulltext: ['fullTextIndexName', 'filter'],
	knn: [...vector, 'filter'],
	ann: indexed,
	hybrid: [...indexed, 'fullTextIndexName'],
}

export function assertQuery(text: string) {
	if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
		throw new TypeError('Expected a non-empty Unicode query')
	}
}

function validate(config: YDBRetrieverConfig) {
	if (!config || typeof config.mode !== 'string' || !Object.hasOwn(modeOptions, config.mode)) {
		throw new YDBVectorStoreConfigError('Expected fulltext, knn, ann or hybrid mode.')
	}

	for (let key of Object.keys(config)) {
		if (!common.includes(key) && !modeOptions[config.mode].includes(key)) {
			throw new YDBVectorStoreConfigError(
				`Unsupported ${config.mode} retriever option "${key}".`
			)
		}
	}

	let layout = searchLayout(config)

	if (
		config.k !== undefined &&
		(!Number.isSafeInteger(config.k) || config.k < 1 || config.k > 4096)
	) {
		throw new YDBVectorStoreConfigError('k must be an integer between 1 and 4096.')
	}

	if (config.mode !== 'fulltext' && typeof config.embeddings?.embedQuery !== 'function') {
		throw new YDBVectorStoreConfigError(`${config.mode} requires embeddings.embedQuery.`)
	}

	return { layout, conditions: metadataFilter(config.filter) }
}

type Retrieve = (text: string, signal: AbortSignal) => Promise<Document[]>

// BaseRetriever forwards only the text and callback manager. Concurrent invocations need independent signals.
let calls = new AsyncLocalStorage<{ retriever: SearchRetriever; signal: AbortSignal }>()

export class SearchRetriever extends BaseRetriever {
	lc_namespace = ['ydbjs', 'retrievers']

	#retrieve: Retrieve

	constructor(retrieve: Retrieve, fields?: BaseRetrieverInput) {
		super(fields)
		this.#retrieve = retrieve
	}

	override async invoke(text: string, options?: RunnableConfig) {
		assertQuery(text)

		let config = ensureConfig(options)
		let signal = config.signal ?? new AbortController().signal
		signal.throwIfAborted()

		return calls.run({ retriever: this, signal }, () => super.invoke(text, config))
	}

	override async _getRelevantDocuments(text: string) {
		let call = calls.getStore()
		if (call?.retriever !== this) {
			throw new Error('Use retriever.invoke(text, options)')
		}

		call.signal.throwIfAborted()
		return this.#retrieve(text, call.signal)
	}
}

/** Read-only retrieval over the same documents and indexes as YDBVectorStore. */
export class YDBRetriever extends SearchRetriever implements AsyncDisposable {
	#handle: QueryClientHandle
	#search: DocumentSearch

	#active = 0
	#closing?: Promise<void>
	#drain?: PromiseWithResolvers<void>

	constructor(config: YDBRetrieverConfig) {
		let { layout, conditions } = validate(config)

		let { mode, k = 4, embeddings } = config

		// LangChain retains its constructor fields for tracing. Never pass the connection or provider.
		let fields: BaseRetrieverInput = {}

		if (config.callbacks !== undefined) {
			fields.callbacks = config.callbacks
		}
		if (config.tags !== undefined) {
			fields.tags = config.tags
		}
		if (config.metadata !== undefined) {
			fields.metadata = config.metadata
		}
		if (config.verbose !== undefined) {
			fields.verbose = config.verbose
		}

		super(
			(text, signal) => this.#search.retrieve(mode, text, k, conditions, embeddings, signal),
			fields
		)

		this.#handle = acquireClient(config)
		this.#search = new DocumentSearch(this.#handle.client, layout)
	}

	override async invoke(text: string, options?: RunnableConfig) {
		if (this.#closing) {
			throw new YDBVectorStoreOperationError('Retriever is closed.')
		}

		this.#active++

		try {
			return await super.invoke(text, options)
		} finally {
			if (--this.#active === 0) {
				this.#drain?.resolve()
			}
		}
	}

	close(): Promise<void> {
		return (this.#closing ??= this.#close())
	}

	async #close() {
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

	[Symbol.asyncDispose]() {
		return this.close()
	}
}
