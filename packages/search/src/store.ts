import { createHash } from 'node:crypto'

import { abortable } from '@ydbjs/abortable'
import { type QueryClient, type QueryExecutor, type SQLClient, fragment } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import { List, ListType } from '@ydbjs/value/list'
import { JsonType, Uint32Type, Utf8, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { Operations, SearchCollection } from './collection.js'
import { object, options, positive } from './schema.js'
import type { JsonData } from './types.js'
import { fieldOverheadBytes, jsonObject, maxBatchBytes } from './values.js'

type Metadata = { readonly [key: string]: JsonData }

export type DocumentInput = {
	id: string
	metadata?: Metadata
} & ({ text: string; chunks?: never } | { chunks: readonly string[]; text?: never }) &
	(
		| { createOnly?: true; expectedVersion?: never }
		| { createOnly?: never; expectedVersion: string }
	)

type Embedding = readonly number[] | Float32Array

export type EmbeddingModel = {
	model: string
	dimensions: number

	embed: (texts: readonly string[], signal: AbortSignal) => Promise<readonly Embedding[]>

	/** Encode queries separately for asymmetric models. Defaults to embed([text], signal). */
	embedQuery?: (text: string, signal: AbortSignal) => Promise<Embedding>
}

export type DocumentHit = {
	id: string
	version: string
	chunkIndex: number
	text: string
	metadata: Metadata
	score?: number
}

type Header = { version: string; chunkCount: number }
type Chunk = { documentId: string; version: string; chunkIndex: number; text: string }
type FirstChunk = Header & Chunk & { metadata: Metadata }

type Mode = 'fulltext' | 'knn' | 'ann' | 'hybrid'

export class DocumentConflictError extends Error {
	constructor() {
		super('Document version changed. Read the current document before replacing it.')
		this.name = 'DocumentConflictError'
	}
}

function collection(client: QueryClient, table: string, model?: EmbeddingModel) {
	let id = new Utf8Type()
	let fields = {
		documentId: new Utf8Type(),
		version: new Utf8Type(),
		chunkIndex: new Uint32Type(),
		chunkCount: new Uint32Type(),
		text: new Utf8Type(),
		metadata: new JsonType(),
	}

	let lexical = { kind: 'fulltext', field: 'text' } as const

	if (model === undefined) {
		return { rows: new SearchCollection(client, { table, id, fields, indexes: { lexical } }) }
	}

	options(model, ['model', 'dimensions', 'embed', 'embedQuery'], 'embedding')
	model = { ...model }
	checkText(model.model, 'model')

	if (typeof model.embed !== 'function') {
		throw new TypeError('Expected an embed function')
	}

	if (model.embedQuery !== undefined && typeof model.embedQuery !== 'function') {
		throw new TypeError('Expected an embedQuery function')
	}

	let embedding = { vector: Float32Vector, dimensions: model.dimensions, model: model.model }
	let rows = new SearchCollection(client, {
		table,
		id,
		fields: { ...fields, embedding },
		indexes: {
			lexical,
			semantic: { kind: 'vector', field: 'embedding', similarity: 'cosine' },
		},
	})

	return { rows, model }
}

function checkText(value: unknown, name: string): asserts value is string {
	if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) {
		throw new TypeError(`Expected non-empty Unicode ${name}`)
	}
}

function key(id: string, position: number) {
	return id + '#' + position
}

function keys(id: string, start: number, end: number) {
	return Array.from({ length: end - start }, (_, i) => {
		return key(id, start + i)
	})
}

function prepare(input: DocumentInput, model?: EmbeddingModel) {
	options(
		input,
		['id', 'text', 'chunks', 'metadata', 'createOnly', 'expectedVersion'],
		'document'
	)
	let { id, expectedVersion, createOnly } = input

	checkText(id, 'id')

	if (Object.hasOwn(input, 'createOnly')) {
		if (createOnly !== true || Object.hasOwn(input, 'expectedVersion')) {
			throw new TypeError('Use createOnly: true or expectedVersion, never both')
		}
	} else if (Object.hasOwn(input, 'expectedVersion')) {
		checkText(expectedVersion, 'expectedVersion')
	}

	if (Object.hasOwn(input, 'text') === Object.hasOwn(input, 'chunks')) {
		throw new TypeError('Provide either text or chunks')
	}

	let source = 'chunks' in input ? input.chunks : [input.text]
	if (!Array.isArray(source)) {
		throw new TypeError('Expected an array of chunks')
	}

	let chunkCount = positive(source.length, 'chunk count', 4096)
	let chunks = Array.from<string>(source)

	let { metadata: data = {} } = input
	let metadata = jsonObject(data)
	let serialized = metadata.value as string

	// Account for every stored column before opening a session or requesting embeddings.
	let vectorBytes = model ? fieldOverheadBytes + model.dimensions * 4 + 1 : 0
	let versionBytes = 64 // SHA-256 in hexadecimal
	let idBytes = Buffer.byteLength(id)
	let size =
		chunkCount *
		(7 * fieldOverheadBytes +
			idBytes * 2 +
			Buffer.byteLength(serialized) +
			versionBytes +
			vectorBytes)

	for (let [index, text] of chunks.entries()) {
		checkText(text, 'chunk')
		size += 1 + String(index).length + Buffer.byteLength(text)
		if (size > maxBatchBytes) {
			throw new RangeError('Document exceeds the 8 MiB batch payload limit')
		}
	}

	let version = createHash('sha256')
		.update(JSON.stringify([chunks, serialized, model?.model, model?.dimensions]))
		.digest('hex')

	return {
		id,
		expected: createOnly ? null : expectedVersion,
		chunks,
		metadata,
		version,
		chunkCount,
	}
}

function encodeEmbedding(value: Embedding, dimensions: number) {
	if (
		(!Array.isArray(value) && !(value instanceof Float32Array)) ||
		value.length !== dimensions
	) {
		throw new RangeError(`Expected ${dimensions} coordinates per embedding`)
	}

	return new Float32Vector(value)
}

async function embed(model: EmbeddingModel, chunks: string[], signal: AbortSignal) {
	signal.throwIfAborted()
	let values = await abortable(signal, model.embed(Object.freeze(chunks), signal))

	if (!Array.isArray(values) || values.length !== chunks.length) {
		throw new TypeError('Expected one embedding per input text')
	}

	return Array.from(values, (value) => {
		return encodeEmbedding(value, model.dimensions)
	})
}

async function embedQuery(model: EmbeddingModel, text: string, signal: AbortSignal) {
	if (!model.embedQuery) {
		let vectors = await embed(model, [text], signal)
		return vectors[0]!
	}

	signal.throwIfAborted()
	let value = await abortable(signal, model.embedQuery(text, signal))

	return encodeEmbedding(value, model.dimensions)
}

type StoreConfig = { table: string; embedding?: EmbeddingModel }
type SemanticConfig = { table: string; embedding: EmbeddingModel }
type DocumentMode<C> = [C] extends [SemanticConfig] ? Mode : 'fulltext'

function semanticStore(store: ReturnType<typeof collection>, mode: string) {
	if (!store.model || !['knn', 'ann', 'hybrid'].includes(mode)) {
		throw new TypeError('Expected fulltext, or knn, ann or hybrid with an embedding model')
	}

	return store
}

export class DocumentStore<C extends StoreConfig = StoreConfig>
	implements Disposable, AsyncDisposable
{
	#operations: Operations
	#store: ReturnType<typeof collection>

	constructor(source: SQLClient | QueryClient, config: C) {
		options(config, ['table', 'embedding'], 'document store')

		this.#operations = new Operations(source)
		this.#store = collection(this.#operations.client, config.table, config.embedding)
	}

	[Symbol.dispose]() {
		this.#operations[Symbol.dispose]()
		this.#store.rows[Symbol.dispose]()
	}

	async [Symbol.asyncDispose]() {
		await this.#operations[Symbol.asyncDispose]()
		await this.#store.rows[Symbol.asyncDispose]()
	}

	/** Provision the table and BM25 index in two separate DDL statements. */
	create(signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			await this.#store.rows.create(operation)
			await this.#store.rows.indexes.lexical.create(operation)
		})
	}

	/** Build the semantic index after loading representative documents. */
	createVectorIndex(
		this: C extends SemanticConfig ? DocumentStore<C> : never,
		signal?: AbortSignal
	) {
		return this.#operations.run(signal, async (operation) => {
			if (!this.#store.model) {
				throw new TypeError('A vector index requires an embedding model')
			}

			await this.#store.rows.indexes.semantic.create(operation)
		})
	}

	/** Check the table and indexes required by the requested search mode. Defaults to fulltext. */
	validate(signal?: AbortSignal): Promise<void>
	validate(settings: { mode: DocumentMode<C> }, signal?: AbortSignal): Promise<void>
	validate(settings: { mode: Mode } | AbortSignal = { mode: 'fulltext' }, signal?: AbortSignal) {
		let config = settings instanceof AbortSignal ? { mode: 'fulltext' as const } : settings

		return this.#operations.run(
			settings instanceof AbortSignal ? settings : signal,
			(operation) => {
				if (settings instanceof AbortSignal && signal !== undefined) {
					throw new TypeError('Provide only one validation signal')
				}

				options(config, ['mode'], 'document validation')
				let { mode } = config

				if (mode === 'fulltext') {
					return this.#store.rows.validate({ indexes: ['lexical'] }, operation)
				}

				let { rows } = semanticStore(this.#store, mode)
				if (mode === 'knn') {
					return rows.validate({ indexes: [] }, operation)
				}

				return rows.validate(
					{ indexes: mode === 'ann' ? ['semantic'] : ['lexical', 'semantic'] },
					operation
				)
			}
		)
	}

	#header(executor: QueryExecutor, id: string, read: true): Promise<FirstChunk | undefined>
	#header(executor: QueryExecutor, id: string): Promise<Header | undefined>
	async #header(executor: QueryExecutor, id: string, read = false) {
		let columns = read
			? fragment`, \`documentId\`, \`chunkIndex\`, \`text\`, \`metadata\``
			: fragment``
		let { text, params } = compileFragment(
			fragment`SELECT \`version\`, \`chunkCount\`${columns} FROM ${this.#store.rows.table} WHERE \`id\` = ${new Utf8(key(id, 0))}`
		)

		let {
			resultSets: [result],
		} = await executor.execute<[Header]>(text, params)

		if (!result || result.truncated) {
			throw new Error('Incomplete document header result')
		}

		let head = result.rows[0]
		if (head) {
			positive(head.chunkCount, 'stored chunk count', 4096)
			checkText(head.version, 'stored version')
		}

		return head
	}

	/** Replace one document atomically. An identical version skips embedding and writes. */
	add(input: DocumentInput, signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			let store = this.#store
			let { id, expected, chunks, chunkCount, metadata, version } = prepare(
				input,
				store.model
			)

			let client = this.#operations.client
			let vectors: Float32Vector[] | undefined

			if (store.model) {
				await store.rows.validateVectors(operation)

				let head = await client.retrySession(
					{ signal: operation, idempotent: true },
					(session) => {
						return this.#header(session, id)
					}
				)

				if (expected !== undefined && expected !== (head?.version ?? null)) {
					throw new DocumentConflictError()
				}

				if (head?.version === version) {
					return { version, chunkCount, changed: false }
				}

				// Do not hold a session across a provider call or overwrite an intervening edit.
				expected = head?.version ?? null
				vectors = await embed(store.model, chunks, operation)
			}

			let records = chunks.map((text, chunkIndex) => {
				return {
					id: key(id, chunkIndex),
					documentId: id,
					chunkIndex,
					chunkCount,
					metadata,
					version,
					text,
				}
			})

			return client.retryTransaction({ signal: operation }, async (tx) => {
				let head = await this.#header(tx, id)

				if (expected !== undefined && expected !== (head?.version ?? null)) {
					throw new DocumentConflictError()
				}

				if (head?.version === version) {
					return { version, chunkCount, changed: false }
				}

				if (head && head.chunkCount > chunkCount) {
					await store.rows
						.withTransaction(tx)
						.delete(keys(id, chunkCount, head.chunkCount), operation)
				}

				if (store.model) {
					await store.rows.withTransaction(tx).upsert(
						records.map((record, i) => {
							return { ...record, embedding: vectors![i]! }
						}),
						operation
					)
				} else {
					await store.rows.withTransaction(tx).upsert(records, operation)
				}

				return { version, chunkCount, changed: true }
			})
		})
	}

	get(id: string, signal?: AbortSignal) {
		return this.#operations.run(signal, (operation) => {
			checkText(id, 'id')

			return this.#operations.client.retryTransaction(
				{ signal: operation, isolation: 'snapshotReadOnly', idempotent: true },
				async (tx) => {
					let head = await this.#header(tx, id, true)

					if (!head) {
						return undefined
					}

					let { version, chunkCount, metadata } = head
					object(metadata, 'stored metadata')
					let chunks: string[] = []

					let append = (row: Chunk) => {
						if (
							row.documentId !== id ||
							row.version !== version ||
							row.chunkIndex !== chunks.length
						) {
							throw new Error('Inconsistent document passage')
						}

						chunks.push(row.text)
					}

					append(head)

					if (chunkCount > 1) {
						// Only the first passage needs metadata. Never fetch embeddings to read a document.
						let ids = new List(
							Array.from({ length: chunkCount - 1 }, (_, i) => {
								return new Utf8(key(id, i + 1))
							}),
							new ListType(new Utf8Type())
						)

						let { text, params } =
							compileFragment(fragment`SELECT \`documentId\`, \`version\`, \`chunkIndex\`, \`text\`
							FROM ${this.#store.rows.table} WHERE \`id\` IN ${ids} ORDER BY \`chunkIndex\``)

						for await (let part of tx.stream<Chunk>(text, params)) {
							if (part.truncated) {
								throw new Error('YDB truncated the document')
							}

							for (let row of part.rows) {
								append(row)
							}
						}

						if (chunks.length !== chunkCount) {
							throw new Error('Missing document passages')
						}
					}

					return { id, version, metadata, chunks }
				}
			)
		})
	}

	delete(id: string, signal?: AbortSignal) {
		return this.#operations.run(signal, (operation) => {
			checkText(id, 'id')

			return this.#operations.client.retryTransaction({ signal: operation }, async (tx) => {
				let head = await this.#header(tx, id)

				if (!head) {
					return false
				}

				await this.#store.rows
					.withTransaction(tx)
					.delete(keys(id, 0, head.chunkCount), operation)

				return true
			})
		})
	}

	/** Return matching passages, including multiple matches from the same document. */
	search(
		request: {
			text: string
			limit: number
			mode?: DocumentMode<C>
		},
		signal?: AbortSignal
	): Promise<DocumentHit[]> {
		return this.#operations.run(signal, async (operation) => {
			options(request, ['text', 'mode', 'limit'], 'document search')
			let { text, mode = 'fulltext', limit } = request

			checkText(text, 'search text')
			positive(limit, 'limit', 4096)

			let store = this.#store
			let fields = ['documentId', 'chunkIndex', 'text', 'metadata', 'version'] as const

			if (mode === 'fulltext') {
				let query = { text, limit, fields }
				let lexical: {
					search(
						input: typeof query,
						signal: AbortSignal
					): Promise<Parameters<typeof passage>[0][]>
				} = store.rows.indexes.lexical

				let hits = await lexical.search(query, operation)

				return hits.map(passage)
			}

			let { model, rows } = semanticStore(store, mode)

			await rows.validateVectors(operation)

			let vector = await embedQuery(model, text, operation)
			let query = { vector, limit, fields }

			if (mode === 'hybrid') {
				return (await rows.hybrid({ ...query, text }, operation)).map(passage)
			}

			if (mode === 'ann') {
				return (await rows.indexes.semantic.search(query, operation)).map(passage)
			}

			return (
				await rows.knn({ ...query, field: 'embedding', similarity: 'cosine' }, operation)
			).map(passage)
		})
	}
}

function passage(hit: {
	fields: {
		documentId: string
		chunkIndex: number
		text: string
		metadata: JsonData
		version: string
	}
	score?: number
}): DocumentHit {
	let { documentId: id, chunkIndex, text, metadata, version } = hit.fields
	object(metadata, 'stored metadata')

	let result = { id, chunkIndex, text, metadata: metadata as Metadata, version }

	return hit.score === undefined ? result : { ...result, score: hit.score }
}
