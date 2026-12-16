import { abortable } from '@ydbjs/abortable'
import { kRegisterLibrary } from '@ydbjs/core'
import type { QueryClient, QueryExecutor, Transaction } from '@ydbjs/query'
import { List, ListType } from '@ydbjs/value/list'
import { typeToString } from '@ydbjs/value/print'

import pkg from '../package.json' with { type: 'json' }
import { Schema, options, positive, quote } from './schema.js'
import { ann, fulltext, hybrid, knn } from './search.js'
import type {
	Ann,
	Definition,
	Fields,
	Fulltext,
	Hit,
	Hybrid,
	Indexes,
	Input,
	Key,
	Knn,
	Projection,
	RecordInput,
	Row,
	ScoredHit,
} from './types.js'
import { validate } from './validate.js'
import { Batch, batch, decode, encodeRow, scalar } from './values.js'

export type {
	Definition,
	Filter,
	Hit,
	Index,
	Metric,
	RecordInput,
	Row,
	ScoredHit,
	VectorField,
} from './types.js'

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

class Documents<K extends Key, F extends Fields> {
	#schema: Schema
	#run: Run
	#client: QueryClient
	#tx?: Transaction | undefined

	constructor(client: QueryClient, schema: Schema, run: Run, tx?: Transaction) {
		this.#client = client
		this.#schema = schema
		this.#run = run
		this.#tx = tx
	}

	#execute<T>(
		signal: AbortSignal,
		idempotent: boolean,
		action: (executor: QueryExecutor) => Promise<T>
	) {
		if (this.#tx) return action(this.#tx)
		return this.#client.retrySession({ signal, idempotent }, action)
	}

	/** All declared columns are required. One invocation commits one batch, or joins the caller's transaction. */
	upsert(records: readonly RecordInput<K, F>[], signal?: AbortSignal): Promise<void> {
		return this.#run(signal, async (operation) => {
			if (!Array.isArray(records)) throw new TypeError('Expected an array of records')
			if (!records.length) return
			let schema = this.#schema
			let rows = batch(schema, records)
			await this.#execute(operation, false, (executor) => {
				return executor.execute(
					schema.upsertSql,
					{ rows },
					this.#tx ? { signal: operation } : { isolation: 'serializableReadWrite' }
				)
			})
		})
	}

	delete(ids: readonly Input<K>[], signal?: AbortSignal): Promise<void> {
		return this.#run(signal, async (operation) => {
			if (!Array.isArray(ids)) throw new TypeError('Expected an array of IDs')
			if (!ids.length) return
			let schema = this.#schema
			let keys = new List(
				Array.from(ids, (id) => {
					return scalar(schema.id, id)
				}),
				new ListType(schema.id)
			)
			let sql = `DECLARE $ids AS ${typeToString(keys.type)};
   DELETE FROM ${quote(schema.table)} WHERE \`id\` IN $ids`
			await this.#execute(operation, false, (executor) => {
				return executor.execute(
					sql,
					{ ids: keys },
					this.#tx ? { signal: operation } : { isolation: 'serializableReadWrite' }
				)
			})
		})
	}

	/** Return found records in first-requested order, skipping duplicate and missing IDs. */
	get(ids: readonly Input<K>[], signal?: AbortSignal): Promise<Row<K, F>[]> {
		return this.#run(signal, async (operation) => {
			if (!Array.isArray(ids)) throw new TypeError('Expected an array of IDs')
			if (!ids.length) return []
			let schema = this.#schema
			let unique = new Map<unknown, ReturnType<typeof scalar>>()
			for (let id of ids) {
				let key = scalar(schema.id, id)
				unique.set(key.value, key)
			}
			let keys = new List([...unique.values()], new ListType(schema.id))
			let names = [...schema.columns.keys()]
			let sql = `DECLARE $ids AS ${typeToString(keys.type)};
   SELECT ${names.map(quote).join(', ')} FROM ${quote(schema.table)} WHERE \`id\` IN $ids`
			let found = await this.#execute(operation, true, async (executor) => {
				let rows = new Map<unknown, Row<K, F>>()
				let stream = executor.stream<unknown[]>(
					sql,
					{ ids: keys },
					{ rowMode: 'array', signal: operation }
				)
				for await (let part of stream) {
					if (part.truncated) throw new Error('YDB truncated the lookup result')
					for (let row of part.rows)
						rows.set(row[0], decode(schema, names, row, 0) as Row<K, F>)
				}
				return rows
			})
			let ordered: Row<K, F>[] = []
			for (let id of unique.keys()) {
				let record = found.get(id)
				if (record) ordered.push(record)
			}
			return ordered
		})
	}
}

export class SearchCollection<K extends Key, const F extends Fields, const I extends Indexes = {}>
	extends Documents<K, F>
	implements Disposable, AsyncDisposable
{
	#client: QueryClient
	#schema: Schema
	#lifetime = new AbortController()
	#pending = new Set<Promise<unknown>>()
	#closed = false

	constructor(client: QueryClient, definition: Definition<K, F, I>) {
		let schema = new Schema(definition)
		super(client, schema, (signal, action) => {
			return this.#run(signal, action)
		})
		this.#schema = schema
		this.#client = client
		client.driver[kRegisterLibrary](pkg.name, pkg.version)
	}

	async #run<T>(
		signal: AbortSignal | undefined,
		action: (signal: AbortSignal) => Promise<T>
	): Promise<T> {
		if (this.#closed) throw new Error('Search collection is disposed')
		let operation = AbortSignal.any(
			signal
				? [this.#client.signal, this.#lifetime.signal, signal]
				: [this.#client.signal, this.#lifetime.signal]
		)
		operation.throwIfAborted()
		let work = action(operation)
		this.#pending.add(work)
		try {
			return await work
		} finally {
			this.#pending.delete(work)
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
		await Promise.allSettled(this.#pending)
	}

	/** Consume a source once, committing bounded batches sequentially. Returns the confirmed count. */
	import(
		source: AsyncIterable<RecordInput<K, F>> | Iterable<RecordInput<K, F>>,
		settings: { batchSize?: number } = {},
		signal?: AbortSignal
	): Promise<number> {
		return this.#run(signal, async (operation) => {
			options(settings, ['batchSize'], 'import')
			let size = positive(settings.batchSize ?? 128, 'batchSize', 4096)
			let iterator =
				Symbol.asyncIterator in source
					? source[Symbol.asyncIterator]()
					: source[Symbol.iterator]()
			let completed = 0
			let current = new Batch(this.#schema)
			let flush = async () => {
				let rows = current.value()
				await this.#client.retrySession({ signal: operation }, (session) => {
					return session.execute(
						this.#schema.upsertSql,
						{ rows },
						{ isolation: 'serializableReadWrite' }
					)
				})
				completed += current.rows.length
				current = new Batch(this.#schema)
			}
			try {
				// The producer is pulled only after the previous write has been acknowledged.
				/* oxlint-disable no-await-in-loop */
				for (;;) {
					operation.throwIfAborted()
					let next = await abortable(operation, Promise.resolve(iterator.next()))
					if (next.done) break
					let row = encodeRow(this.#schema, next.value)
					if (!current.append(row)) {
						await flush()
						current.append(row)
					}
					if (current.rows.length === size) await flush()
				}
				/* oxlint-enable no-await-in-loop */
				if (current.rows.length) await flush()
				return completed
			} catch (cause) {
				try {
					if (iterator.return)
						await abortable(operation, Promise.resolve(iterator.return()))
				} catch (cleanup) {
					if (cleanup !== cause)
						throw new SearchImportError(
							completed,
							new AggregateError([cause, cleanup], 'Source cleanup failed', { cause })
						)
				}
				throw new SearchImportError(completed, cause)
			}
		})
	}

	withTransaction(tx: Transaction) {
		if (!this.#client.ownsTransaction(tx))
			throw new TypeError("Expected a transaction from this collection's QueryClient")
		return new Documents<K, F>(
			this.#client,
			this.#schema,
			(signal, action) => {
				return this.#run(signal, action)
			},
			tx
		)
	}

	#ddl(sql: string, signal: AbortSignal) {
		return this.#client.retrySession({ signal }, async (session) => {
			await session.execute(sql)
		})
	}

	create(signal?: AbortSignal) {
		return this.#run(signal, (operation) => {
			return this.#ddl(this.#schema.create(), operation)
		})
	}

	createIndex(name: keyof I & string, signal?: AbortSignal) {
		return this.#run(signal, (operation) => {
			return this.#ddl(this.#schema.createIndex(name), operation)
		})
	}

	/** Check the table, columns, and ready indexes when opening a collection or after a schema change. */
	validate(signal?: AbortSignal) {
		return this.#run(signal, (operation) => {
			return validate(this.#client, this.#schema, operation)
		})
	}

	#search<T>(plan: ReturnType<typeof knn>, signal: AbortSignal): Promise<T[]> {
		return this.#client.retrySession({ signal, idempotent: true }, async (session) => {
			let result: T[] = []
			let stream = session.stream<unknown[]>(plan.sql, plan.parameters, {
				rowMode: 'array',
				isolation: 'snapshotReadOnly',
			})
			for await (let part of stream) {
				if (part.truncated) throw new Error('YDB truncated the search result')
				for (let row of part.rows) {
					let fields = decode(this.#schema, plan.names, row, plan.scored ? 2 : 1)
					if (plan.scored) {
						let score = row[1]
						if (typeof score !== 'number' || !Number.isFinite(score))
							throw new Error(
								'YDB returned an invalid score. Check stored vectors and index settings.'
							)
						result.push({ id: row[0], fields, score } as T)
					} else {
						result.push({ id: row[0], fields } as T)
					}
				}
			}
			return result
		})
	}

	knn<const S extends Projection<F> = undefined>(
		query: Knn<F, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#run(signal, (operation) => {
			return this.#search(knn(this.#schema, query), operation)
		})
	}

	ann<const S extends Projection<F> = undefined>(
		query: Ann<F, I, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#run(signal, (operation) => {
			return this.#search(ann(this.#schema, query), operation)
		})
	}

	fulltext<const S extends Projection<F> = undefined>(
		query: Fulltext<F, I, S>,
		signal?: AbortSignal
	): Promise<ScoredHit<K, F, S>[]> {
		return this.#run(signal, (operation) => {
			return this.#search(fulltext(this.#schema, query), operation)
		})
	}

	/** Rank the union of both candidate pools. candidateFilter applies after fusion. */
	hybrid<const S extends Projection<F> = undefined>(
		query: Hybrid<F, I, S>,
		signal?: AbortSignal
	): Promise<Hit<K, F, S>[]> {
		return this.#run(signal, (operation) => {
			return this.#search(hybrid(this.#schema, query), operation)
		})
	}
}
