import { randomUUID } from 'node:crypto'

import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error'
import {
	type CreateIndexParams,
	type DeleteIndexParams,
	type DeleteVectorParams,
	type DeleteVectorsParams,
	type DescribeIndexParams,
	type IndexStats,
	MastraVector,
	type QueryResult,
	type QueryVectorParams,
	type UpdateVectorParams,
	type UpsertVectorParams,
	validateTopK,
	validateUpsertInput,
} from '@mastra/core/vector'

import { type QueryClient, SessionPoolClosedError } from '@ydbjs/query'
import {
	type QueryClientHandle,
	type QueryClientSource,
	acquireQueryClient,
	inQueryScope,
} from '@ydbjs/query/interop'
import { type JsonData, SearchCollection } from '@ydbjs/search'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { bindFilter, bindGroup, memoryCleanup } from './vector-filter.js'
import { type Layout, VectorTables, component, metadataNames } from './vector-table.js'

export type YDBVectorOptions = QueryClientSource & {
	id: string
	disableInit?: boolean
	/** Opt into atomic application deletes and source replacement. Memory cleanup is paged separately. */
	maxGroupRows?: number
}

type Request = { signal?: AbortSignal }

type Create = CreateIndexParams &
	Request & {
		/** Required string columns for group replacement and frequently filtered metadata. */
		metadataFields?: readonly string[]
		/** Optional Mastra metadata hints. These keys remain queryable in the JSON column. */
		metadataIndexes?: readonly string[]
	}

type Query = QueryVectorParams & Request & { minScore?: number }

type Metadata = Record<string, JsonData>

function unsupported(text: string): never {
	throw new MastraError({
		id: 'MASTRA_VECTOR_YDB_UNSUPPORTED',
		text,
		domain: ErrorDomain.MASTRA_VECTOR,
		category: ErrorCategory.USER,
	})
}

function options(input: object, allowed: readonly string[]) {
	for (let name of Object.keys(input)) {
		if (name !== 'signal' && name !== 'indexName' && !allowed.includes(name)) {
			unsupported(`Unsupported YDBVector option "${name}"`)
		}
	}
}

function validId(id: string) {
	if (typeof id !== 'string' || !id.trim() || !id.isWellFormed()) {
		throw new TypeError('Expected a non-empty Unicode ID')
	}

	return id
}

function snapshotVector(input: number[]) {
	if (!Array.isArray(input) || input.length < 1 || input.length > 16384) {
		throw new TypeError('Expected a dense vector with 1 to 16384 coordinates')
	}

	return new Float32Vector(input)
}

function validateVector(input: Float32Vector, spec: Layout) {
	if (input.dimension !== spec.dimension) {
		throw new TypeError(`Expected a dense vector of dimension ${spec.dimension}`)
	}

	if (spec.metric === 'cosine') {
		let squared = 0
		let bytes = input.value
		let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

		for (let i = 0; i < input.dimension; i++) {
			let x = view.getFloat32(i * 4, true)
			squared += x * x
		}

		if (!(squared >= 2 ** -62 && squared <= 2 ** 63)) {
			throw new RangeError('Normalize the cosine vector before writing')
		}
	}

	return input
}

function attributes(input: unknown, spec: Layout) {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	) {
		throw new TypeError('Expected a metadata object')
	}

	// Mastra Workspace includes optional top-level type and mimeType even when unset.
	let metadata = input as Metadata

	for (let key of Object.keys(metadata)) {
		if (metadata[key] === undefined) {
			delete metadata[key]
		}
	}

	let extra: Record<`meta_${string}`, string> = Object.create(null)
	for (let name of spec.metadataFields) {
		let value = metadata[name]
		if (!Object.hasOwn(metadata, name) || typeof value !== 'string' || !value.isWellFormed()) {
			throw new TypeError(`Missing or invalid string metadata field "${name}"`)
		}

		extra[`meta_${name}`] = value
	}

	return { ...extra, metadata }
}

function searchMetric(spec: Layout) {
	switch (spec.metric) {
		case 'cosine':
			return { similarity: 'cosine' } as const
		case 'euclidean':
			return { distance: 'euclidean' } as const
		case 'dotproduct':
			return { similarity: 'inner_product' } as const
	}
}

function open(client: QueryClient, table: string, spec: Layout) {
	let extra: Record<`meta_${string}`, Utf8Type> = Object.create(null)

	for (let field of spec.metadataFields) {
		extra[`meta_${field}`] = new Utf8Type()
	}

	let fields = Object.assign(extra, {
		id: new Utf8Type(),
		metadata: new JsonType(),
		embedding: { vector: Float32Vector, dimensions: spec.dimension },
	})

	return new SearchCollection(client, { table, primaryKey: ['id'], fields })
}

/** Each logical index is a persistent row table with its own dimension, metric and metadata columns. */
export class YDBVector extends MastraVector implements AsyncDisposable {
	#handle: QueryClientHandle
	#tables: VectorTables
	#maxGroupRows: number | undefined

	#active = 0
	#closing?: Promise<void>
	#drain?: PromiseWithResolvers<void>

	#lease = {
		[Symbol.dispose]: () => {
			if (--this.#active === 0) {
				this.#drain?.resolve()
			}
		},
	}

	constructor(config: YDBVectorOptions) {
		let { id, disableInit, maxGroupRows } = config
		super({ id, disableInit: disableInit ?? false })

		if (
			maxGroupRows !== undefined &&
			(!Number.isSafeInteger(maxGroupRows) || maxGroupRows < 1 || maxGroupRows > 4096)
		) {
			throw new RangeError('maxGroupRows must be an integer between 1 and 4096')
		}

		component.parse(id)

		this.#maxGroupRows = maxGroupRows
		this.#handle = acquireQueryClient(config)
		this.#tables = new VectorTables(this.#handle.client, id)
	}

	/** Drain complete store operations before closing any resources created by this adapter. */
	close(): Promise<void> {
		if (!this.#closing) {
			if (this.#active) {
				this.#drain = Promise.withResolvers<void>()
			}

			this.#closing = this.#finish()
		}

		return this.#closing
	}

	async #finish() {
		await this.#drain?.promise
		await this.#handle.close()
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close()
	}

	// A single request can span multiple session leases, from DescribeTable through DML.
	#begin(signal?: AbortSignal) {
		if (this.#closing) {
			throw new Error('YDBVector is closed')
		}

		signal?.throwIfAborted()
		if (this.#handle.client.closed) {
			throw new SessionPoolClosedError()
		}

		if (inQueryScope(this.#handle.client)) {
			throw new Error('Use YDBVector outside SQL callbacks')
		}

		this.#active++
		return this.#lease
	}

	#groupLimit() {
		return this.#maxGroupRows ?? unsupported('Set maxGroupRows to enable filter-based writes')
	}

	/** Physical path for opening the same table with SearchCollection. */
	tableName(indexName: string) {
		return this.#tables.table(indexName)
	}

	override async createIndex(request: Create) {
		using _ = this.#begin(request.signal)
		options(request, ['dimension', 'metric', 'metadataFields', 'metadataIndexes'])

		let {
			indexName,
			dimension,
			metric = 'cosine',
			signal,
			metadataFields: columns,
			metadataIndexes,
		} = request

		// Mastra Memory supplies metadataIndexes, while SemanticRecall reopens by name and dimension.
		if (metadataIndexes !== undefined) {
			metadataNames.parse(metadataIndexes)
		}

		let metadataFields = columns === undefined ? undefined : metadataNames.parse(columns).sort()

		if (!this.disableInit && process.env['MASTRA_DISABLE_STORAGE_INIT'] !== 'true') {
			await this.#tables.create(
				{ indexName, dimension, metric, metadataFields: metadataFields ?? [] },
				signal
			)
		}

		let spec = await this.#tables.read(indexName, signal)
		if (
			spec.dimension !== dimension ||
			spec.metric !== metric ||
			(metadataFields !== undefined &&
				(spec.metadataFields.length !== metadataFields.length ||
					spec.metadataFields.some((name, i) => name !== metadataFields[i])))
		) {
			throw new Error(
				'Existing YDB vector index has a different dimension, metric or metadata fields'
			)
		}

		await using rows = open(this.#handle.client, this.tableName(indexName), spec)
		await rows.validate(signal)
	}

	override async listIndexes(signal?: AbortSignal) {
		using _ = this.#begin(signal)
		return await this.#tables.list(signal)
	}

	override async describeIndex(request: DescribeIndexParams & Request): Promise<IndexStats> {
		using _ = this.#begin(request.signal)
		options(request, [])

		let { indexName, signal } = request
		let spec = await this.#tables.read(indexName, signal)
		await using rows = open(this.#handle.client, this.tableName(indexName), spec)
		let count = await rows.count(signal)

		if (count > BigInt(Number.MAX_SAFE_INTEGER)) {
			throw new RangeError('Index count is not exactly representable in Mastra')
		}

		return { dimension: spec.dimension, metric: spec.metric, count: Number(count) }
	}

	override async deleteIndex(request: DeleteIndexParams & Request) {
		using _ = this.#begin(request.signal)
		options(request, [])

		if (this.disableInit || process.env['MASTRA_DISABLE_STORAGE_INIT'] === 'true') {
			unsupported('Schema management is disabled')
		}

		await this.#tables.drop(request.indexName, request.signal)
	}

	override async upsert(request: UpsertVectorParams & Request) {
		using _ = this.#begin(request.signal)
		options(request, ['vectors', 'ids', 'metadata', 'deleteFilter'])

		let { indexName, vectors, metadata, ids, deleteFilter, signal } = request
		validateUpsertInput('YDB', vectors, metadata, ids)

		if (
			!Array.isArray(vectors) ||
			vectors.length > 4096 ||
			(metadata !== undefined &&
				(!Array.isArray(metadata) || metadata.length !== vectors.length)) ||
			(ids !== undefined && !Array.isArray(ids))
		) {
			throw new TypeError(
				'Expected one ID and metadata object per vector, up to 4096 vectors'
			)
		}

		let keys =
			ids === undefined ? Array.from(vectors, () => randomUUID()) : Array.from(ids, validId)
		let replacement =
			deleteFilter === undefined
				? undefined
				: { maxRows: this.#groupLimit(), group: bindGroup(deleteFilter) }

		// Snapshot before the schema RPC. Bound the packed payload before copying a large batch.
		let bytes = 0
		let packed = Array.from(vectors, (value) => {
			if (Array.isArray(value)) {
				bytes += value.length * 4 + 1
				if (bytes > 8 * 1024 * 1024) {
					throw new RangeError('Vector payload exceeds the 8 MiB batch limit')
				}
			}

			return snapshotVector(value)
		})
		let data = structuredClone(metadata)

		let spec = await this.#tables.read(indexName, signal)
		await using rows = open(this.#handle.client, this.tableName(indexName), spec)

		let records = packed.map((value, i) => {
			let fields = attributes(data === undefined ? {} : data[i], spec)
			return Object.assign(fields, { id: keys[i]!, embedding: validateVector(value, spec) })
		})

		if (replacement) {
			let group = replacement.group(spec.metadataFields)
			await rows.replaceWhere(
				{ filter: group, records, maxRows: replacement.maxRows },
				signal
			)
		} else {
			await rows.upsert(records, signal)
		}

		return keys
	}

	override async query(request: Query): Promise<QueryResult[]> {
		using _ = this.#begin(request.signal)
		options(request, ['queryVector', 'topK', 'filter', 'includeVector', 'minScore'])

		let {
			indexName,
			queryVector,
			filter,
			includeVector = false,
			topK = 10,
			minScore,
			signal,
		} = request

		if (!queryVector) {
			unsupported('YDBVector requires a dense queryVector')
		}

		validateTopK('YDB', topK)
		if (
			typeof includeVector !== 'boolean' ||
			(minScore !== undefined && !Number.isFinite(minScore))
		) {
			throw new TypeError('Expected a boolean includeVector and a finite minScore')
		}

		let condition = filter === undefined ? undefined : bindFilter(filter)
		let target = snapshotVector(queryVector)

		let spec = await this.#tables.read(indexName, signal)
		await using rows = open(this.#handle.client, this.tableName(indexName), spec)

		let hits = await rows.knn(
			{
				field: 'embedding',
				vector: target,
				...searchMetric(spec),
				limit: topK,
				fields: includeVector
					? (['metadata', 'embedding'] as const)
					: (['metadata'] as const),
				...(condition ? { filter: condition(spec.metadataFields) } : {}),
			},
			signal
		)

		let results: QueryResult[] = []
		for (let hit of hits) {
			let score = spec.metric === 'euclidean' ? 1 / (1 + hit.score) : hit.score
			if (minScore !== undefined && score <= minScore) {
				continue
			}

			let metadata = hit.fields.metadata
			if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
				throw new Error('Expected object metadata in YDBVector')
			}

			let item: QueryResult = { id: hit.key, score, metadata: metadata as Metadata }
			if ('embedding' in hit.fields) {
				item.vector = Array.from(hit.fields.embedding)
			}

			results.push(item)
		}

		return results
	}

	override async updateVector(request: UpdateVectorParams & Request) {
		using _ = this.#begin(request.signal)
		options(request, ['id', 'update'])

		let { indexName, id, signal } = request
		let { update } = request

		if (!id) {
			unsupported('Updating vectors requires an ID')
		}
		validId(id)

		for (let key of Object.keys(update)) {
			if (key !== 'vector' && key !== 'metadata') {
				unsupported('Unsupported update field')
			}
		}

		let packed = update.vector === undefined ? undefined : snapshotVector(update.vector)
		let data = structuredClone(update.metadata)

		let spec = await this.#tables.read(indexName, signal)
		await using rows = open(this.#handle.client, this.tableName(indexName), spec)
		let fields = data === undefined ? undefined : attributes(data, spec)

		if (packed) {
			await rows.patch(id, { ...fields, embedding: validateVector(packed, spec) }, signal)
		} else if (fields) {
			await rows.patch(id, fields, signal)
		} else {
			throw new TypeError('Expected metadata or a vector to update')
		}
	}

	override async deleteVector(request: DeleteVectorParams & Request) {
		options(request, ['id'])

		await this.deleteVectors({
			indexName: request.indexName,
			ids: [request.id],
			...(request.signal ? { signal: request.signal } : {}),
		})
	}

	override async deleteVectors(request: DeleteVectorsParams & Request) {
		using _ = this.#begin(request.signal)
		options(request, ['ids', 'filter'])

		let { indexName, filter, ids, signal } = request
		if ((ids === undefined) === (filter === undefined)) {
			throw new TypeError('Provide either ids or filter')
		}

		if (ids !== undefined && (!Array.isArray(ids) || ids.length > 4096)) {
			throw new TypeError('Expected an array of up to 4096 IDs')
		}

		if (ids !== undefined) {
			let keys = Array.from(ids, validId)
			let spec = await this.#tables.read(indexName, signal)
			await using rows = open(this.#handle.client, this.tableName(indexName), spec)
			await rows.delete(keys, signal)
			return
		}

		let cleanup = memoryCleanup(indexName, filter)
		if (cleanup) {
			await this.#cleanup(indexName, cleanup, signal)
			return
		}

		let bind = bindFilter(filter, 'delete')
		let maxRows = this.#groupLimit()
		let spec = await this.#tables.read(indexName, signal)
		await using rows = open(this.#handle.client, this.tableName(indexName), spec)

		await rows.deleteWhere({ filter: bind(spec.metadataFields), maxRows }, signal)
	}

	async #cleanup(
		indexName: string,
		cleanup: NonNullable<ReturnType<typeof memoryCleanup>>,
		signal = AbortSignal.timeout(120_000)
	) {
		let completed = 0

		try {
			let spec = await this.#tables.read(indexName, signal)
			if (cleanup.dimension !== spec.dimension) {
				throw new Error('Memory index name does not match the stored dimension')
			}

			await using rows = open(this.#handle.client, this.tableName(indexName), spec)
			let filter = cleanup.bind(spec.metadataFields)
			let limit = 256

			for (;;) {
				signal.throwIfAborted()

				// Each page commits independently. Deleted keys no longer match the next page.
				// oxlint-disable-next-line no-await-in-loop
				let count = await rows.deletePage({ filter, limit }, signal)
				completed += count
				if (count < limit) return
			}
		} catch (error) {
			// Memory catches background cleanup failures and can otherwise leave stale vectors silently.
			this.logger.warn('YDB Memory vector cleanup did not complete', { completed })
			throw error
		}
	}
}
