import { abortable } from '@ydbjs/abortable'
import { kRegisterLibrary } from '@ydbjs/core'
import {
	type Fragment,
	type QueryClient,
	type QueryExecutor,
	type SQLClient,
	SessionPoolClosedError,
	type TX,
	type Transaction,
	fragment,
} from '@ydbjs/query'
import { compileFragment, inQueryScope, queryClientOf, transactionOf } from '@ydbjs/query/interop'
import { Uint64 } from '@ydbjs/value/primitive'

import pkg from '../package.json' with { type: 'json' }
import { maxBatchRows } from './budget.js'
import { filter, keyRange } from './filter.js'
import { type IndexHandles, bindIndexes } from './indexes.js'
import {
	type EncodedKey,
	deleteStatement,
	encodeKey,
	keyCondition,
	keyToken,
	resultKey,
	resultToken,
} from './keys.js'
import { groupWrite, patchStatement } from './records.js'
import { Schema, options, positive } from './schema.js'
import { ann, fulltext, hybrid, knn } from './search.js'
import type {
	Ann,
	CollectionDefinition,
	Definition,
	Fields,
	Filter,
	Fulltext,
	Group,
	Hit,
	Hybrid,
	Indexes,
	KeyFields,
	KeyInput,
	KeyRange,
	KeySpec,
	KeyValue,
	Knn,
	NonEmpty,
	Patch,
	Projection,
	RecordInput,
	ResultFields,
	Row,
	ScoredHit,
	SelectedFields,
} from './types.js'
import {
	TableLayout,
	checkPrimaryKey,
	checkVectors,
	createVectorTable,
	describeTable,
} from './storage.js'
import { checkProjection, describeCollection, validateDescription } from './validate.js'
import { Batch, batch, decode, decodePart, encodeRow, scalar } from './values.js'

/** completed counts only records in acknowledged batches. A failed write may have committed. */
export class SearchImportError extends Error {
	constructor(
		readonly completed: number,
		cause: unknown
	) {
		super(`Import stopped after ${completed} confirmed records`, { cause })
		this.name = 'SearchImportError'
	}
}

type Run = <T>(
	signal: AbortSignal | undefined,
	action: (signal: AbortSignal) => Promise<T>
) => Promise<T>

export type SearchRecords<K extends KeySpec, F extends Fields> = Pick<
	Documents<K, F>,
	| 'primaryKey'
	| 'keyOf'
	| 'get'
	| 'getRange'
	| 'upsert'
	| 'delete'
	| 'count'
	| 'patch'
	| 'deleteWhere'
	| 'replaceWhere'
>

type RecordReader = { get(...args: never[]): Promise<unknown[]>; readonly primaryKey: KeySpec }
type Declaration = { readonly primaryKey: KeySpec; readonly fields: Fields }

export type InferRow<C extends RecordReader | Declaration> = C extends Declaration
	? Row<C['fields']>
	: C extends RecordReader
		? Awaited<ReturnType<C['get']>>[number]
		: never

export type InferInput<C extends { upsert(records: never): unknown } | Declaration> =
	C extends Declaration
		? RecordInput<C['fields']>
		: C extends { upsert(records: readonly (infer R)[]): unknown }
			? R
			: never

export type InferId<C extends RecordReader | Declaration> = C['primaryKey'] extends readonly [
	infer Name extends keyof InferRow<C>,
]
	? InferRow<C>[Name]
	: Pick<InferRow<C>, C['primaryKey'][number] & keyof InferRow<C>>

let schemas = new WeakMap<object, Schema>()

export function defineCollection<
	const K extends KeySpec,
	const F extends Fields,
	const I extends Indexes = {},
>(definition: Definition<K, F, I>): CollectionDefinition<K, F, I> {
	let schema = new Schema(definition)
	schemas.set(schema.definition, schema)

	return schema.definition as CollectionDefinition<K, F, I>
}

class Documents<K extends KeySpec, F extends Fields> {
	#schema: Schema
	#run: Run
	#client: QueryClient
	#tx?: Transaction | undefined
	#layout: TableLayout

	constructor(
		client: QueryClient,
		schema: Schema,
		run: Run,
		layout: TableLayout,
		tx?: Transaction
	) {
		this.#client = client
		this.#schema = schema
		this.#layout = layout
		this.#run = run
		this.#tx = tx
	}

	get primaryKey() {
		return this.#schema.primaryKey as Readonly<K>
	}

	readonly keyOf = <R extends Pick<RecordInput<F>, K[number] & keyof F>>(
		row: R
	): KeyValue<K, F> => {
		let schema = this.#schema
		let parts = schema.primaryKey.map((name) => {
			let property = row && Object.getOwnPropertyDescriptor(row, name)
			if (!property || !('value' in property)) {
				throw new TypeError(`Missing primary key field "${name}"`)
			}

			return scalar(schema.columns.get(name)!, property.value).value
		})

		return resultKey(schema, parts) as KeyValue<K, F>
	}

	#execute<T>(
		signal: AbortSignal,
		idempotent: boolean,
		action: (executor: QueryExecutor) => Promise<T>
	) {
		if (this.#tx) {
			return action(this.#tx)
		}

		return this.#client.retrySession({ signal, idempotent }, action)
	}

	/** All declared columns are required. One invocation commits one batch, or joins the caller's transaction. */
	upsert(records: readonly RecordInput<F>[], signal?: AbortSignal): Promise<void> {
		return this.#run(signal, (operation) => this.#write(this.#prepare(records), operation))
	}

	/** Validate and snapshot a batch before an asynchronous step such as table creation. No I/O until invoked. */
	prepareUpsert(records: readonly RecordInput<F>[]) {
		let rows = this.#prepare(records)

		return (signal?: AbortSignal) =>
			this.#run(signal, (operation) => this.#write(rows, operation))
	}

	#prepare(records: readonly RecordInput<F>[]) {
		if (!Array.isArray(records)) {
			throw new TypeError('Expected an array of records')
		}

		return records.length ? batch(this.#schema, records) : undefined
	}

	async #write(rows: ReturnType<typeof batch> | undefined, operation: AbortSignal) {
		if (!rows) {
			return
		}

		let { text, params } = compileFragment(this.#schema.upsert(rows))

		await this.#layout.checkWrite(operation, this.#tx)

		await this.#execute(operation, false, (executor) => {
			return executor.execute(
				text,
				params,
				this.#tx ? { signal: operation } : { isolation: 'serializableReadWrite' }
			)
		})
	}

	delete(keys: readonly KeyInput<K, F>[], signal?: AbortSignal): Promise<void> {
		return this.#run(signal, async (operation) => {
			if (!Array.isArray(keys)) {
				throw new TypeError('Expected an array of keys')
			}

			if (!keys.length) {
				return
			}

			positive(keys.length, 'Number of keys', 4096)

			let schema = this.#schema
			let encoded = Array.from(keys, (key) => encodeKey(schema, key))
			let { text, params } = compileFragment(deleteStatement(schema, encoded))

			await this.#layout.checkKey(operation, this.#tx)

			await this.#execute(operation, false, (executor) => {
				return executor.execute(
					text,
					params,
					this.#tx ? { signal: operation } : { isolation: 'serializableReadWrite' }
				)
			})
		})
	}

	count(signal?: AbortSignal): Promise<bigint>
	count(settings: { filter: Filter<F> }, signal?: AbortSignal): Promise<bigint>
	count(settings?: { filter: unknown } | AbortSignal, signal?: AbortSignal): Promise<bigint> {
		return this.#run(settings instanceof AbortSignal ? settings : signal, async (operation) => {
			let where = fragment``

			if (settings instanceof AbortSignal && signal !== undefined) {
				throw new TypeError('Provide only one count signal')
			}

			if (settings !== undefined && !(settings instanceof AbortSignal)) {
				options(settings, ['filter'], 'count')
				let fields = new Set<string>()
				where = fragment` WHERE ${filter(this.#schema, settings.filter, { fields })}`

				await this.#layout.checkKey(operation, this.#tx, fields)
			}

			let { text, params } = compileFragment(
				fragment`SELECT COUNT(*) FROM ${this.#schema.tableId}${where}`
			)

			return this.#execute(operation, true, async (executor) => {
				let {
					resultSets: [result],
				} = await executor.execute<[[bigint]]>(text, params, {
					signal: operation,
					rowMode: 'array',
				})

				let count = result?.rows[0]?.[0]

				if (
					!result ||
					result.truncated ||
					result.rows.length !== 1 ||
					typeof count !== 'bigint' ||
					count < 0n
				) {
					throw new Error('Invalid count result from YDB')
				}

				return count
			})
		})
	}

	/** Update only the supplied fields. Missing IDs stay absent. */
	patch(key: KeyInput<K, F>, changes: Patch<F, K>, signal?: AbortSignal): Promise<void> {
		return this.#run(signal, async (operation) => {
			let { text, params } = compileFragment(patchStatement(this.#schema, key, changes))

			let names = Object.keys(changes)

			await this.#layout.checkFields(operation, names, { tx: this.#tx, inputs: names })

			await this.#execute(operation, false, (executor) => {
				return executor.execute(
					text,
					params,
					this.#tx ? { signal: operation } : { isolation: 'serializableReadWrite' }
				)
			})
		})
	}

	/** Reject the entire operation when more than maxRows match. */
	deleteWhere(
		request: { filter: NonEmpty<Filter<F>>; maxRows: number },
		signal?: AbortSignal
	): Promise<number> {
		return this.#run(signal, (operation) => {
			let write = groupWrite(this.#client, this.#schema, request, 'delete')

			return this.#tx
				? write(this.#tx, operation)
				: this.#client.retryTransaction({ signal: operation }, write)
		})
	}

	/** Replace one equality group without claiming IDs that belong to other groups. */
	replaceWhere(
		request: {
			filter: Group<K extends readonly [string] ? ResultFields<K, F> : F>
			records: readonly RecordInput<F>[]
			maxRows: number
		},
		signal?: AbortSignal
	): Promise<number> {
		return this.#run(signal, (operation) => {
			let write = groupWrite(this.#client, this.#schema, request, 'replace')

			return this.#tx
				? write(this.#tx, operation)
				: this.#client.retryTransaction({ signal: operation }, write)
		})
	}

	/** Read a bounded primary key interval in ascending key order. */
	getRange<const S extends readonly (keyof ResultFields<K, F> & string)[]>(
		request: { filter: KeyRange<K, F>; fields: S; limit: number },
		signal?: AbortSignal
	): Promise<(KeyFields<K, F> & SelectedFields<ResultFields<K, F>, S>)[]>
	getRange(
		request: { filter: KeyRange<K, F>; limit: number; fields?: never },
		signal?: AbortSignal
	): Promise<Row<F>[]>
	getRange(
		request: { filter: unknown; limit: number; fields?: readonly string[] },
		signal?: AbortSignal
	): Promise<unknown[]> {
		return this.#run(signal, (operation) => {
			options(request, ['filter', 'fields', 'limit'], 'getRange')

			let schema = this.#schema
			let condition = keyRange(schema, request.filter)
			let limit = new Uint64(BigInt(positive(request.limit, 'limit', 4096)))
			let { fields } = request

			let names =
				fields === undefined
					? schema.lookup
					: [...schema.primaryKey, ...schema.projection(fields)]

			let order = schema.columnList(schema.primaryKey)
			let clause = fragment`WHERE ${condition} ORDER BY ${order} LIMIT ${limit}`

			return this.#read(names, clause, operation)
		})
	}

	/** Return found records in first-requested order, skipping duplicate and missing keys. */
	get<const S extends readonly (keyof ResultFields<K, F> & string)[]>(
		keys: readonly KeyInput<K, F>[],
		settings: { fields: S },
		signal?: AbortSignal
	): Promise<(KeyFields<K, F> & SelectedFields<ResultFields<K, F>, S>)[]>
	get(keys: readonly KeyInput<K, F>[], signal?: AbortSignal): Promise<Row<F>[]>
	get(
		keys: readonly KeyInput<K, F>[],
		settings?: { fields: readonly string[] } | AbortSignal,
		signal?: AbortSignal
	): Promise<unknown[]> {
		return this.#run(settings instanceof AbortSignal ? settings : signal, (operation) => {
			let schema = this.#schema

			if (settings instanceof AbortSignal && signal !== undefined) {
				throw new TypeError('Provide only one lookup signal')
			}

			let names: readonly string[]
			if (settings !== undefined && !(settings instanceof AbortSignal)) {
				options(settings, ['fields'], 'get')
				names = [...schema.primaryKey, ...schema.projection(settings.fields)]
			} else {
				names = schema.lookup
			}

			if (!Array.isArray(keys)) {
				throw new TypeError('Expected an array of keys')
			}

			if (!keys.length) {
				return Promise.resolve([])
			}

			positive(keys.length, 'Number of keys', 4096)

			let unique = new Map<unknown, EncodedKey>()

			for (let key of keys) {
				let encoded = encodeKey(schema, key)
				unique.set(keyToken(encoded), encoded)
			}

			let condition = keyCondition(schema, [...unique.values()])

			return this.#read(names, fragment`WHERE ${condition}`, operation, unique)
		})
	}

	async #read(
		names: readonly string[],
		clause: Fragment,
		operation: AbortSignal,
		keys?: ReadonlyMap<unknown, EncodedKey>
	) {
		let schema = this.#schema
		let { text, params } = compileFragment(
			fragment`SELECT ${schema.columnList(names)} FROM ${schema.tableId} ${clause}`
		)

		await this.#layout.checkFields(operation, names, { tx: this.#tx })

		return this.#execute(operation, true, async (executor) => {
			let rows: Row<F>[] = []
			let found = keys && new Map<unknown, Row<F>>()
			let raw = this.#layout.raw(names)
			let stream = executor.stream<unknown[]>(text, params, {
				rowMode: 'array',
				signal: operation,
				raw,
			})

			for await (let part of stream) {
				if (part.truncated) {
					throw new Error('YDB truncated the lookup result')
				}

				if (raw) {
					decodePart(part)
				}

				checkProjection(schema, part, names)

				for (let row of part.rows) {
					let record = decode(schema, names, row, 0) as Row<F>

					if (keys && found) {
						let token = resultToken(schema, row)
						if (!keys.has(token) || found.has(token)) {
							throw new Error('Lookup result does not match the declared primary key')
						}

						found.set(token, record)
					} else {
						rows.push(record)
					}
				}
			}

			if (keys && found) {
				for (let key of keys.keys()) {
					let record = found.get(key)
					if (record) {
						rows.push(record)
					}
				}
			}

			return rows
		})
	}
}

export class Operations {
	#lifetime = new AbortController()
	#active = 0
	#drain?: PromiseWithResolvers<void>
	#closed = false

	readonly client: QueryClient

	constructor(source: SQLClient | QueryClient) {
		this.client = queryClientOf(source)
	}

	async run<T>(
		signal: AbortSignal | undefined,
		action: (signal: AbortSignal) => Promise<T>,
		bound = false
	): Promise<T> {
		if (this.#closed) {
			throw new Error('Search collection is disposed')
		}

		if (!bound && this.client.closed && !this.client.signal.aborted) {
			throw new SessionPoolClosedError()
		}

		if (!bound && inQueryScope(this.client)) {
			throw new Error(
				'Independent collection operations cannot run inside a SQL callback or a raw QueryClient callback on the same client. Use collection.withTransaction(tx) for records in sql.begin().'
			)
		}

		let operation = AbortSignal.any(
			signal
				? [this.client.signal, this.#lifetime.signal, signal]
				: [this.client.signal, this.#lifetime.signal]
		)

		if (operation.aborted) {
			// A database error used as a cancellation reason must not replay an enclosing transaction.
			if (operation.reason instanceof DOMException) {
				throw operation.reason
			}

			let error = new Error('Search operation cancelled', { cause: operation.reason })
			error.name = 'AbortError'
			throw error
		}

		this.#active++

		try {
			return await action(operation)
		} finally {
			if (--this.#active === 0) {
				this.#drain?.resolve()
			}
		}
	}

	/** Cancel this collection's work without closing the caller's client. */
	[Symbol.dispose]() {
		this.#closed = true
		this.#lifetime.abort()
	}

	/** Let already accepted operations finish before leaving the scope. */
	async [Symbol.asyncDispose]() {
		this.#closed = true

		if (this.#active) {
			this.#drain ??= Promise.withResolvers<void>()
			await this.#drain.promise
		}
	}
}

export const kTableLayout: unique symbol = Symbol('tableLayout')

export class SearchCollection<
	const K extends KeySpec,
	const F extends Fields,
	const I extends Indexes = {},
>
	extends Documents<K, F>
	implements Disposable, AsyncDisposable
{
	#client: QueryClient
	#schema: Schema
	#operations: Operations
	#tableLayout: TableLayout
	#indexes?: IndexHandles<K, F, I>

	constructor(source: SQLClient | QueryClient, definition: Definition<K, F, I>) {
		let operations = new Operations(source)
		let { client } = operations
		let schema = schemas.get(definition) ?? new Schema(definition)
		let layout = new TableLayout(client, schema)

		super(client, schema, operations.run.bind(operations), layout)

		this.#tableLayout = layout
		this.#operations = operations
		this.#schema = schema
		this.#client = client

		client.driver[kRegisterLibrary]?.(pkg.name, pkg.version)
	}

	[Symbol.dispose]() {
		this.#operations[Symbol.dispose]()
	}

	[Symbol.asyncDispose]() {
		return this.#operations[Symbol.asyncDispose]()
	}

	/** Commit one page of matching rows. Repeat until fewer than limit are removed. */
	deletePage(
		request: { filter: NonEmpty<Filter<F>>; limit: number },
		signal?: AbortSignal
	): Promise<number> {
		return this.#operations.run(signal, (operation) => {
			let write = groupWrite(this.#client, this.#schema, request, 'page')

			return this.#client.retryTransaction({ signal: operation }, write)
		})
	}

	/** Pull the source once and commit each batch separately. SearchImportError.completed excludes any unconfirmed batch. */
	import(
		source: AsyncIterable<RecordInput<F>> | Iterable<RecordInput<F>>,
		settings: { batchSize?: number } | AbortSignal = {},
		signal?: AbortSignal
	): Promise<number> {
		if (this.#client.closed && !this.#client.signal.aborted) {
			return Promise.reject(new SearchImportError(0, new SessionPoolClosedError()))
		}

		let config = settings instanceof AbortSignal ? {} : settings

		return this.#operations.run(
			settings instanceof AbortSignal ? settings : signal,
			async (operation) => {
				if (settings instanceof AbortSignal && signal !== undefined) {
					throw new TypeError('Provide only one import signal')
				}

				options(config, ['batchSize'], 'import')
				let size = positive(
					config.batchSize === undefined ? 128 : config.batchSize,
					'batchSize',
					maxBatchRows
				)

				let iterator: AsyncIterator<RecordInput<F>> | Iterator<RecordInput<F>> | undefined
				let completed = 0
				let current = new Batch(this.#schema)

				let flush = async () => {
					let { text, params } = compileFragment(this.#schema.upsert(current.value()))

					await this.#tableLayout.checkWrite(operation)

					await this.#client.retrySession({ signal: operation }, (session) => {
						return session.execute(text, params, { isolation: 'serializableReadWrite' })
					})

					completed += current.rows.length
					current = new Batch(this.#schema)
				}

				try {
					iterator =
						Symbol.asyncIterator in source
							? source[Symbol.asyncIterator]()
							: source[Symbol.iterator]()

					// Do not pull another item while a write is in flight.
					/* oxlint-disable no-await-in-loop */
					for (;;) {
						operation.throwIfAborted()

						if (this.#client.closed) {
							throw new SessionPoolClosedError()
						}

						let next = await abortable(operation, Promise.resolve(iterator.next()))
						if (next.done) {
							break
						}

						let row = encodeRow(this.#schema, next.value)
						if (!current.append(row)) {
							await flush()
							current.append(row)
						}

						if (current.rows.length === size) {
							await flush()
						}
					}
					/* oxlint-enable no-await-in-loop */

					if (current.rows.length) {
						await flush()
					}

					return completed
				} catch (cause) {
					try {
						if (iterator?.return) {
							let cleanupSignal = AbortSignal.any([
								operation,
								AbortSignal.timeout(5000),
							])

							await abortable(cleanupSignal, Promise.resolve(iterator.return()))
						}
					} catch (cleanup) {
						if (cleanup !== cause) {
							throw new SearchImportError(
								completed,
								new AggregateError([cause, cleanup], 'Source cleanup failed', {
									cause,
								})
							)
						}
					}

					throw new SearchImportError(completed, cause)
				}
			}
		)
	}

	/** Bind record operations to this attempt. Only the caller commits or retries. */
	withTransaction(handle: TX | Transaction): SearchRecords<K, F> {
		let tx = typeof handle === 'function' ? transactionOf(handle) : handle

		if (!this.#client.ownsTransaction(tx)) {
			throw new TypeError("Expected a transaction from this collection's QueryClient")
		}

		return new Documents<K, F>(
			this.#client,
			this.#schema,
			(signal, action) => {
				return this.#operations.run(signal, action, true)
			},
			this.#tableLayout,
			tx
		)
	}

	#ddl(sql: string, signal: AbortSignal) {
		return this.#client.retrySession({ signal }, async (session) => {
			await session.execute(sql)
		})
	}

	/** Create the table only. Load representative vectors before building an ANN index. */
	create(signal?: AbortSignal): Promise<void>
	create(settings: { ifNotExists: boolean }, signal?: AbortSignal): Promise<void>
	create(settings?: AbortSignal | { ifNotExists: boolean }, signal?: AbortSignal) {
		return this.#operations.run(
			settings instanceof AbortSignal ? settings : signal,
			(operation) => {
				if (settings instanceof AbortSignal && signal !== undefined) {
					throw new TypeError('Provide only one create signal')
				}

				let ifNotExists = false

				if (settings !== undefined && !(settings instanceof AbortSignal)) {
					options(settings, ['ifNotExists'], 'create')
					ifNotExists = settings.ifNotExists
					if (typeof ifNotExists !== 'boolean') {
						throw new TypeError('ifNotExists must be a boolean')
					}
				}

				let generation = this.#tableLayout.invalidate()

				if (!this.#schema.vectors.size) {
					return this.#ddl(this.#schema.create(ifNotExists), operation)
				}

				return this.#createVectors(ifNotExists, operation, generation)
			}
		)
	}

	async #createVectors(ifNotExists: boolean, signal: AbortSignal, generation: number) {
		let table = await createVectorTable(this.#client, this.#schema, ifNotExists, signal)

		checkPrimaryKey(this.#schema, table)
		this.#tableLayout.remember(checkVectors(this.#schema, table), table, generation)
	}

	/** Wait for ADD INDEX. Cancellation stops waiting and does not establish whether the server finished. */
	createIndex(name: keyof I & string, signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			let index = this.#schema.index(name)
			let fields = [...(index.prefix ?? []), index.field]

			await this.#tableLayout.checkFields(operation, fields, { inputs: fields })

			try {
				await this.#ddl(this.#schema.createIndex(name), operation)
			} finally {
				// An interrupted build can still change the table on the server.
				this.#tableLayout.invalidate()
			}
		})
	}

	get indexes(): IndexHandles<K, F, I> {
		let schema = this.#schema

		return (this.#indexes ??= bindIndexes<K, F, I>(schema, {
			create: (name, signal) => this.createIndex(name, signal),
			ann: (name, request, signal) =>
				this.#operations.run(signal, (operation) =>
					this.#search(ann(schema, request, name), operation)
				),
			fulltext: (name, request, signal) =>
				this.#operations.run(signal, (operation) =>
					this.#search(fulltext(schema, request, name), operation)
				),
		}))
	}

	/** Quoted physical path for interpolation into SQL and transaction templates. */
	get table() {
		return this.#schema.tableId
	}

	/** Build a parenthesized predicate without WHERE, using logical field names. */
	where(expression: Filter<F>, settings?: { alias: string }): Fragment {
		if (settings === undefined) {
			return filter(this.#schema, expression)
		}

		options(settings, ['alias'], 'where')
		let { alias } = settings
		if (typeof alias !== 'string') {
			throw new TypeError('Expected a table alias')
		}

		return filter(this.#schema, expression, { alias })
	}

	get [kTableLayout]() {
		return this.#tableLayout
	}

	/** Local declaration. No database access. */
	get definition(): CollectionDefinition<K, F, I> {
		return this.#schema.definition as CollectionDefinition<K, F, I>
	}

	/** Check stored vector settings. An index alone cannot verify a declared model ID. */
	validateVectors(signal?: AbortSignal): Promise<boolean> {
		return this.#operations.run(signal, (operation) => this.#tableLayout.check(operation))
	}

	/** Inspect the actual table even when its schema differs from the declaration. */
	describe(signal?: AbortSignal) {
		return this.#operations.run(signal, async (operation) => {
			let table = await describeTable(this.#client, this.#schema, operation)

			return describeCollection(this.#schema.table, table)
		})
	}

	/** Check all columns and either all declared indexes or an explicit subset. */
	validate(signal?: AbortSignal): Promise<void>
	validate(
		settings: { indexes: readonly (keyof I & string)[] },
		signal?: AbortSignal
	): Promise<void>
	validate(settings?: { indexes: readonly string[] } | AbortSignal, signal?: AbortSignal) {
		return this.#operations.run(
			settings instanceof AbortSignal ? settings : signal,
			async (operation) => {
				if (settings instanceof AbortSignal && signal !== undefined) {
					throw new TypeError('Provide only one validation signal')
				}

				let names: string[] | undefined
				if (settings !== undefined && !(settings instanceof AbortSignal)) {
					options(settings, ['indexes'], 'validation')

					if (!Array.isArray(settings.indexes)) {
						throw new TypeError('Expected an array of index names')
					}

					names = [...settings.indexes]
					for (let name of names) {
						this.#schema.index(name)
					}
				}

				let generation = this.#tableLayout.invalidate()
				let table = await describeTable(this.#client, this.#schema, operation)

				this.#tableLayout.remember(
					validateDescription(this.#schema, table, names),
					table,
					generation,
					true
				)
			}
		)
	}

	async #search<T>(plan: ReturnType<typeof knn>, signal: AbortSignal): Promise<T[]> {
		await this.#tableLayout.checkFields(signal, plan.names, {
			vectorField: plan.vectorField,
			inputs: plan.predicateFields,
		})

		return this.#client.retrySession({ signal, idempotent: true }, async (session) => {
			let result: T[] = []
			let size = this.#schema.primaryKey.length
			let raw = this.#tableLayout.raw(plan.names)

			let stream = session.stream<unknown[]>(plan.text, plan.params, {
				rowMode: 'array',
				raw,
				isolation: 'snapshotReadOnly',
			})

			for await (let part of stream) {
				if (part.truncated) {
					throw new Error('YDB truncated the search result')
				}

				if (raw) {
					decodePart(part)
				}

				checkProjection(this.#schema, part, plan.names, plan.scored)

				for (let row of part.rows) {
					let key = resultKey(this.#schema, row)
					let fields = decode(
						this.#schema,
						plan.names,
						row,
						plan.scored ? size + 1 : size
					)

					if (plan.scored) {
						let score = row[size]
						if (typeof score !== 'number' || !Number.isFinite(score)) {
							throw new Error(
								'YDB returned an invalid score. Check stored vectors and index settings.'
							)
						}

						result.push({ key, fields, score } as T)
					} else {
						result.push({ key, fields } as T)
					}
				}
			}

			return result
		})
	}

	/** Rank all matching rows. Cosine queries exclude stored vectors with unsafe norms. */
	knn<const S extends Projection<ResultFields<K, F>> = undefined>(
		query: Knn<F, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#operations.run(signal, (operation) => {
			return this.#search(knn(this.#schema, query), operation)
		})
	}

	/** Approximate search within the index prefix. The result may contain fewer than limit hits. */
	ann<const S extends Projection<ResultFields<K, F>> = undefined>(
		query: Ann<F, I, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#operations.run(signal, (operation) => {
			return this.#search(ann(this.#schema, query), operation)
		})
	}

	/** Rank by BM25 with the selected index's analyzer and corpus statistics. */
	fulltext<const S extends Projection<ResultFields<K, F>> = undefined>(
		query: Fulltext<K, F, I, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#operations.run(signal, (operation) => {
			return this.#search(fulltext(this.#schema, query), operation)
		})
	}

	/** Rank the union of both candidate pools. candidateFilter applies after fusion. */
	hybrid<const S extends Projection<ResultFields<K, F>> = undefined>(
		query: Hybrid<K, F, I, S>,
		signal?: AbortSignal
	): Promise<Hit<K, F, S>[]> {
		return this.#operations.run(signal, (operation) => {
			return this.#search(hybrid(this.#schema, query), operation)
		})
	}
}
