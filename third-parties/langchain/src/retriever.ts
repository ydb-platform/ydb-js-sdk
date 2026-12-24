import { AsyncLocalStorage } from 'node:async_hooks'

import { Document } from '@langchain/core/documents'
import { BaseRetriever } from '@langchain/core/retrievers'
import { type RunnableConfig, ensureConfig, raceWithSignal } from '@langchain/core/runnables'

export type YDBRetrieverConfig<Hit, Metadata extends object> = {
	search: (text: string, signal: AbortSignal) => Promise<readonly Hit[]>
	document: (hit: Hit) => { id: string; pageContent: string; metadata: Metadata }
}

// BaseRetriever passes only the query and callback manager to _getRelevantDocuments.
// A mutable signal on the retriever would mix concurrent calls.
let calls = new AsyncLocalStorage<AbortSignal>()

/** Map ranked hits from an application-owned search into LangChain documents. */
export class YDBRetriever<Hit, Metadata extends object> extends BaseRetriever<Metadata> {
	lc_namespace = ['ydbjs', 'retrievers']

	#search: YDBRetrieverConfig<Hit, Metadata>['search']
	#document: YDBRetrieverConfig<Hit, Metadata>['document']

	constructor({ search, document }: YDBRetrieverConfig<Hit, Metadata>) {
		super()

		if (typeof search !== 'function' || typeof document !== 'function') {
			throw new TypeError('Expected search and document functions')
		}

		this.#search = search
		this.#document = document
	}

	override async invoke(text: string, options?: RunnableConfig) {
		if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
			throw new TypeError('Expected a non-empty Unicode query')
		}

		let config = ensureConfig(options)
		let signal = config.signal ?? new AbortController().signal
		signal.throwIfAborted()

		return calls.run(signal, () => {
			return super.invoke(text, config)
		})
	}

	override async _getRelevantDocuments(text: string) {
		let signal = calls.getStore()
		if (!signal) {
			throw new Error('Use retriever.invoke(text, options)')
		}

		signal.throwIfAborted()
		let hits = await raceWithSignal(this.#search(text, signal), signal)
		signal.throwIfAborted()

		return hits.map((hit) => {
			let doc = this.#document(hit)

			if (
				typeof doc.id !== 'string' ||
				!doc.id.trim() ||
				typeof doc.pageContent !== 'string'
			) {
				throw new TypeError('Expected a string document ID and text')
			}

			if (!doc.metadata || typeof doc.metadata !== 'object' || Array.isArray(doc.metadata)) {
				throw new TypeError('Expected document metadata')
			}

			return new Document<Metadata>(doc)
		})
	}
}
