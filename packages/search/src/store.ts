import { createHash } from 'node:crypto'

import { abortable } from '@ydbjs/abortable'
import type { QueryClient, SQLClient } from '@ydbjs/query'
import { JsonType, Uint32Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import {
	fieldBytes,
	fieldOverheadBytes,
	float32VectorBytes,
	maxBatchBytes,
	maxBatchRows,
} from './budget.js'
import { Operations, SearchCollection, type SearchRecords, kTableLayout } from './collection.js'
import { groupWrite } from './records.js'
import { object, options, positive } from './schema.js'
import type { JsonData } from './types.js'
import { jsonObject } from './values.js'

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

type Mode = 'fulltext' | 'knn' | 'ann' | 'hybrid'

export class DocumentConflictError extends Error {
	constructor() {
		super('Document version changed. Read the current document and try again.')
		this.name = 'DocumentConflictError'
	}
}

let requiredIndexes = {
	fulltext: ['lexical'],
	knn: [],
	ann: ['semantic'],
	hybrid: ['lexical', 'semantic'],
} as const

let maxChunks = maxBatchRows
let primaryKey = ['documentId', 'chunkIndex'] as const

let passageFields = {
	documentId: new Utf8Type(),
	chunkIndex: new Uint32Type(),
	version: new Utf8Type(),
	chunkCount: new Uint32Type(),
	text: new Utf8Type(),
	metadata: new JsonType(),
}

// Each passage stores two Uint32 fields and a SHA-256 version in hexadecimal.
let versionBytes = 64
let passageHeaderBytes = 3 * fieldOverheadBytes + versionBytes

type PassageRecords = SearchRecords<typeof primaryKey, typeof passageFields>

function collection(client: QueryClient, table: string, model?: EmbeddingModel) {
	let lexical = { kind: 'fulltext', field: 'text' } as const

	if (model === undefined) {
		return {
			rows: new SearchCollection(client, {
				table,
				primaryKey,
				fields: passageFields,
				indexes: { lexical },
			}),
		}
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
		primaryKey,
		fields: { ...passageFields, embedding },
		indexes: {
			lexical,
			semantic: { kind: 'vector', field: 'embedding', similarity: 'cosine' },
		},
	})

	rows[kTableLayout].trackIndexes = true

	return { rows, model }
}

function checkText(value: unknown, name: string): asserts value is string {
	if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) {
		throw new TypeError(`Expected non-empty Unicode ${name}`)
	}
}

function checkHeader(head: { version: string; chunkCount: number }) {
	positive(head.chunkCount, 'stored chunk count', maxChunks)
	checkText(head.version, 'stored version')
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

	let chunkCount = positive(source.length, 'chunk count', maxChunks)
	let chunks = Array.from<string>(source)

	let { metadata: data = {} } = input
	let metadata = jsonObject(data)
	let serialized = metadata.value as string

	let repeatedBytes = passageHeaderBytes + fieldBytes(id) + fieldBytes(serialized)
	if (model) repeatedBytes += float32VectorBytes(model.dimensions)

	let bytes = chunkCount * repeatedBytes
	for (let text of chunks) {
		checkText(text, 'chunk')
		bytes += fieldBytes(text)

		if (bytes > maxBatchBytes) {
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

type Prepared = ReturnType<typeof prepare>

async function readHeader(
	rows: Pick<PassageRecords, 'get'>,
	{ id, expected }: Pick<Prepared, 'id' | 'expected'>,
	signal: AbortSignal
) {
	let [head] = await rows.get(
		[{ documentId: id, chunkIndex: 0 }],
		{ fields: ['version', 'chunkCount'] },
		signal
	)

	if (head) {
		checkHeader(head)
	}

	if (expected !== undefined && expected !== (head?.version ?? null)) {
		throw new DocumentConflictError()
	}

	return head
}

async function readPassages(
	rows: Pick<PassageRecords, 'getRange'>,
	id: string,
	version: string,
	start: number,
	end: number,
	signal: AbortSignal
) {
	let passages = await rows.getRange(
		{
			filter: { documentId: id, chunkIndex: { gte: start, lt: end } },
			fields: ['version', 'text'],
			limit: end - start,
		},
		signal
	)

	if (passages.length !== end - start) {
		throw new Error('Missing document passages')
	}

	for (let [offset, row] of passages.entries()) {
		if (row.documentId !== id || row.version !== version || row.chunkIndex !== start + offset) {
			throw new Error('Inconsistent document passage')
		}
	}

	return passages
}

async function replace<R>(
	rows: Pick<PassageRecords, 'get' | 'deleteWhere'> & {
		upsert(records: readonly R[], signal: AbortSignal): Promise<void>
	},
	records: readonly R[],
	document: Prepared,
	signal: AbortSignal
) {
	let { id, version, chunkCount } = document
	let head = await readHeader(rows, document, signal)

	if (head?.version === version) {
		return { version, chunkCount, changed: false }
	}

	if (head && head.chunkCount > chunkCount) {
		await rows.deleteWhere(
			{
				filter: { documentId: id, chunkIndex: { gte: chunkCount, lt: head.chunkCount } },
				maxRows: head.chunkCount - chunkCount,
			},
			signal
		)
	}

	await rows.upsert(records, signal)

	return { version, chunkCount, changed: true }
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
					return this.#store.rows.validate(
						{ indexes: requiredIndexes.fulltext },
						operation
					)
				}

				let { rows } = semanticStore(this.#store, mode)
				return rows.validate({ indexes: requiredIndexes[mode] }, operation)
			}
		)
	}

	/** Replace one document atomically. An identical version skips embedding and writes. */
	add(input: DocumentInput, signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			let store = this.#store
			let document = prepare(input, store.model)
			let { id, chunks, chunkCount, metadata, version } = document

			function record(text: string, chunkIndex: number) {
				return { documentId: id, chunkIndex, chunkCount, metadata, version, text }
			}

			let client = this.#operations.client

			if (!store.rows[kTableLayout].validated) {
				await store.rows.validate({ indexes: [] }, operation)
			}

			if (store.model) {
				let head = await readHeader(store.rows, document, operation)
				if (head?.version === version) {
					return { version, chunkCount, changed: false }
				}

				// Do not hold a session across a provider call or overwrite an intervening edit.
				document.expected = head?.version ?? null

				let vectors = await embed(store.model, chunks, operation)
				let records = chunks.map((text, i) => ({
					...record(text, i),
					embedding: vectors[i]!,
				}))

				return client.retryTransaction({ signal: operation }, (tx) =>
					replace(store.rows.withTransaction(tx), records, document, operation)
				)
			}

			let records = chunks.map(record)

			return client.retryTransaction({ signal: operation }, (tx) =>
				replace(store.rows.withTransaction(tx), records, document, operation)
			)
		})
	}

	#snapshot<T>(
		signal: AbortSignal,
		read: (rows: Pick<PassageRecords, 'get' | 'getRange'>) => Promise<T>
	) {
		return this.#operations.client.retryTransaction(
			{ signal, isolation: 'snapshotReadOnly', idempotent: true },
			(tx) => read(this.#store.rows.withTransaction(tx))
		)
	}

	get(id: string, signal?: AbortSignal) {
		return this.#operations.run(signal, (operation) => {
			checkText(id, 'id')

			return this.#snapshot(operation, async (rows) => {
				let [head] = await rows.get(
					[{ documentId: id, chunkIndex: 0 }],
					{ fields: ['version', 'chunkCount', 'text', 'metadata'] },
					operation
				)

				if (!head) {
					return undefined
				}

				checkHeader(head)
				let { version, chunkCount, metadata } = head
				object(metadata, 'stored metadata')
				let chunks = [head.text]

				if (chunkCount > 1) {
					let tail = await readPassages(rows, id, version, 1, chunkCount, operation)
					for (let row of tail) {
						chunks.push(row.text)
					}
				}

				return { id, version, metadata, chunks }
			})
		})
	}

	/** Read a passage and its neighbors in document order. Pass the hit version to reject stale context. */
	getChunks(
		request: { id: string; around: number; before?: number; after?: number; version?: string },
		signal?: AbortSignal
	): Promise<{ chunkIndex: number; text: string }[]> {
		return this.#operations.run(signal, (operation) => {
			options(request, ['id', 'around', 'before', 'after', 'version'], 'document context')
			let { id, around, before = 0, after = 0, version } = request
			checkText(id, 'id')

			if (Object.hasOwn(request, 'version')) {
				checkText(version, 'version')
			}

			for (let [name, value] of Object.entries({ around, before, after })) {
				if (!Number.isSafeInteger(value) || value < 0 || value >= maxChunks) {
					throw new RangeError(`${name} must be an integer from 0 to ${maxChunks - 1}`)
				}
			}

			return this.#snapshot(operation, async (rows) => {
				let head = await readHeader(rows, { id, expected: version }, operation)
				if (!head || around >= head.chunkCount) {
					return []
				}

				let start = Math.max(0, around - before)
				let end = Math.min(head.chunkCount, around + after + 1)
				let passages = await readPassages(rows, id, head.version, start, end, operation)

				return passages.map(({ chunkIndex, text }) => ({ chunkIndex, text }))
			})
		})
	}

	delete(id: string, signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			checkText(id, 'id')

			let client = this.#operations.client
			let schema = this.#store.rows[kTableLayout].schema
			let remove = groupWrite(
				client,
				schema,
				{ filter: { documentId: id }, maxRows: maxChunks },
				'deleteDocument'
			)
			let deleted = await client.retryTransaction({ signal: operation }, remove)

			return deleted > 0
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
			let { text, mode = 'fulltext' as const, limit } = request

			checkText(text, 'search text')
			positive(limit, 'limit', 4096)

			let store = this.#store
			let fields = ['text', 'metadata', 'version'] as const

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

			await rows[kTableLayout].checkSearch(operation, requiredIndexes[mode])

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
	key: { documentId: string; chunkIndex: number }
	fields: {
		text: string
		metadata: JsonData
		version: string
	}
	score?: number
}): DocumentHit {
	let { documentId: id, chunkIndex } = hit.key
	let { text, metadata, version } = hit.fields
	object(metadata, 'stored metadata')

	let result = { id, chunkIndex, text, metadata: metadata as Metadata, version }

	return hit.score === undefined ? result : { ...result, score: hit.score }
}
