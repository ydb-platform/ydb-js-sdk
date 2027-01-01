import { kRegisterLibrary } from '@ydbjs/core'
import type { Transaction, TransactionOptions } from '@ydbjs/query'
import {
	type QueryClientHandle,
	type QueryClientSource,
	acquireQueryClient,
} from '@ydbjs/query/interop'
import { type SQL, type TablesRelationalConfig, TransactionRollbackError } from 'drizzle-orm'
import { $with, type YdbCTE, type YdbSelection, bindQuery, select, withQueries } from './select.js'
import type { YdbIndexView, YdbTable } from './core.js'
import { YdbCount } from './count.js'
import { insert, remove, update } from './mutations.js'
import { type YdbRelationalQueries, relationalQueries } from './relations.js'
import pkg from '../package.json' with { type: 'json' }
import { type ExecuteOptions, Session, assertIndependent } from './session.js'

export type {
	YdbRelationalQueries,
	YdbRelationalQuery,
	YdbRelationalQueryBuilder,
} from './relations.js'
export type { YdbCount } from './count.js'
export type {
	InsertBuilder,
	InsertMutation,
	Mutation,
	ReturningMutation,
	UpdateSet,
} from './mutations.js'
export type { Derived as YdbDerived, YdbSubquery } from './sources.js'
export type { WithBuilder, YdbCTE, YdbSelect, YdbSelectBuilder, YdbSelection } from './select.js'
export type { ExecuteOptions } from './session.js'

class Statements<R extends TablesRelationalConfig> {
	#session: Session
	#queries?: YdbRelationalQueries<R>
	protected readonly relations: R

	constructor(session: Session, relations: R) {
		this.#session = session
		this.relations = relations
	}

	get query(): YdbRelationalQueries<R> {
		return (this.#queries ??= relationalQueries(this.#session, this.relations))
	}

	/** Returns native rows from one result set. A statement without results returns an empty array. */
	async execute(query: SQL, options?: ExecuteOptions) {
		return this.#session.execute(bindQuery(query), options)
	}

	/** Await a row count or select it as an uncorrelated scalar. For per-key counts use GROUP BY. */
	$count(table: YdbTable | YdbIndexView, filters?: SQL) {
		return new YdbCount(this.#session, table, filters)
	}

	readonly $with = $with

	with(...ctes: YdbCTE[]) {
		let session = this.#session
		return {
			...withQueries(session, ctes),
			insert<T extends YdbTable>(table: T) {
				return insert(session, table, 'insert', ctes)
			},
			upsert<T extends YdbTable>(table: T) {
				return insert(session, table, 'upsert', ctes)
			},
			replace<T extends YdbTable>(table: T) {
				return insert(session, table, 'replace', ctes)
			},
			update<T extends YdbTable>(table: T) {
				return update(session, table, ctes)
			},
			delete<T extends YdbTable>(table: T) {
				return remove(session, table, ctes)
			},
		}
	}

	select<Fields extends YdbSelection | undefined = undefined>(fields?: Fields) {
		return select(this.#session, fields)
	}

	selectDistinct<Fields extends YdbSelection | undefined = undefined>(fields?: Fields) {
		return select(this.#session, fields, [], true)
	}

	insert<T extends YdbTable>(table: T) {
		return insert(this.#session, table, 'insert')
	}

	/** Supply the full key and client-generated fields. Omitted columns keep existing values or use server defaults on insert. */
	upsert<T extends YdbTable>(table: T) {
		return insert(this.#session, table, 'upsert')
	}

	/** Provide every declared column. YDB also resets any columns absent from the table declaration. */
	replace<T extends YdbTable>(table: T) {
		return insert(this.#session, table, 'replace')
	}

	update<T extends YdbTable>(table: T) {
		return update(this.#session, table)
	}

	delete<T extends YdbTable>(table: T) {
		return remove(this.#session, table)
	}
}

type RollbackState = { error?: TransactionRollbackError }

class YdbTransaction<R extends TablesRelationalConfig = {}> extends Statements<R> {
	#rollback: RollbackState

	constructor(transaction: Transaction, relations: R, rollback: RollbackState) {
		super(new Session(transaction), relations)
		this.#rollback = rollback
	}

	rollback(): never {
		this.#rollback.error ??= new TransactionRollbackError()
		throw this.#rollback.error
	}
}

class YdbDatabase<R extends TablesRelationalConfig = {}>
	extends Statements<R>
	implements AsyncDisposable
{
	#handle: QueryClientHandle

	constructor(handle: QueryClientHandle, relations: R) {
		super(new Session(handle.client), relations)
		this.#handle = handle
	}

	get $client() {
		return this.#handle.client
	}

	/** The SDK may replay the whole callback. Use tx for every statement in this attempt. */
	async transaction<T>(
		callback: (tx: YdbTransaction<R>) => Promise<T>,
		options: TransactionOptions = {}
	): Promise<T> {
		if (typeof callback !== 'function') throw new TypeError('Expected a transaction callback.')
		assertIndependent(this.$client)
		return this.$client.retryTransaction(options, async (transaction) => {
			// A failed statement can prevent registering commit hooks and trigger a retry.
			let rollback: RollbackState = {}
			let tx = new YdbTransaction(transaction, this.relations, rollback)
			let result: T
			try {
				result = await callback(tx)
			} catch (error) {
				throw rollback.error ?? error
			}
			if (rollback.error) throw rollback.error
			return result
		})
	}

	async close() {
		assertIndependent(this.$client)
		await this.#handle.close()
	}

	[Symbol.asyncDispose]() {
		return this.close()
	}
}

export type { YdbDatabase, YdbTransaction }

/** A string opens a driver and pool. An existing QueryClient or SQL tag keeps ownership of both. */
export function drizzle<R extends TablesRelationalConfig = {}>(
	source: string,
	config?: { relations: R }
): YdbDatabase<R>
export function drizzle<R extends TablesRelationalConfig = {}>(
	source: QueryClientSource & { relations?: R }
): YdbDatabase<R>
export function drizzle<R extends TablesRelationalConfig>(
	source: string | (QueryClientSource & { relations?: R }),
	config?: { relations: R }
): YdbDatabase<R> {
	let options = typeof source === 'string' ? { connectionString: source } : source
	let relations =
		(typeof source === 'string' ? config?.relations : source?.relations) ?? ({} as R)
	let handle = acquireQueryClient(options)
	handle.client.driver[kRegisterLibrary]?.(pkg.name, pkg.version)
	return new YdbDatabase(handle, relations)
}
