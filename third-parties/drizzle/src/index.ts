import { kRegisterLibrary } from '@ydbjs/core'
import type { Transaction, TransactionOptions } from '@ydbjs/query'
import {
	type QueryClientHandle,
	type QueryClientSource,
	acquireQueryClient,
} from '@ydbjs/query/interop'
import { type SQL, TransactionRollbackError } from 'drizzle-orm'
import { $with, type YdbCTE, type YdbSelection, bindQuery, select, withQueries } from './select.js'
import type { YdbTable } from './core.js'
import { insert, remove, update } from './mutations.js'
import pkg from '../package.json' with { type: 'json' }
import { type ExecuteOptions, Session, assertIndependent } from './session.js'

export type { InsertBuilder, Mutation, UpdateSet } from './mutations.js'
export type { Derived as YdbDerived, YdbSubquery } from './sources.js'
export type { WithBuilder, YdbCTE, YdbSelect, YdbSelectBuilder, YdbSelection } from './select.js'
export type { ExecuteOptions } from './session.js'

class Statements {
	#session: Session

	constructor(session: Session) {
		this.#session = session
	}

	/** Returns native rows from one result set. A statement without results returns an empty array. */
	async execute(query: SQL, options?: ExecuteOptions) {
		return this.#session.execute(bindQuery(query), options)
	}

	readonly $with = $with

	with(...ctes: YdbCTE[]) {
		return withQueries(this.#session, ctes)
	}

	select<Fields extends YdbSelection | undefined = undefined>(fields?: Fields) {
		return select(this.#session, fields)
	}

	insert<T extends YdbTable>(table: T) {
		return insert(this.#session, table, 'insert')
	}

	/** Existing rows retain omitted nullable columns. All rows in one call must set the same columns. */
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

	delete(table: YdbTable) {
		return remove(this.#session, table)
	}
}

class YdbTransaction extends Statements {
	#transaction: Transaction

	constructor(transaction: Transaction) {
		super(new Session(transaction))
		this.#transaction = transaction
	}

	rollback(): never {
		let error = new TransactionRollbackError()
		// Catching Drizzle's rollback exception in user code must not turn it into a commit.
		this.#transaction.beforeCommit(() => {
			throw error
		})
		throw error
	}
}

class YdbDatabase extends Statements implements AsyncDisposable {
	#handle: QueryClientHandle

	constructor(handle: QueryClientHandle) {
		super(new Session(handle.client))
		this.#handle = handle
	}

	get $client() {
		return this.#handle.client
	}

	/** The SDK may replay the whole callback. Use tx for every statement in this attempt. */
	async transaction<T>(
		callback: (tx: YdbTransaction) => Promise<T>,
		options: TransactionOptions = {}
	): Promise<T> {
		if (typeof callback !== 'function') throw new TypeError('Expected a transaction callback.')
		assertIndependent(this.$client)
		return this.$client.retryTransaction(options, (transaction) =>
			callback(new YdbTransaction(transaction))
		)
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
export function drizzle(source: string | QueryClientSource): YdbDatabase {
	let handle = acquireQueryClient(
		typeof source === 'string' ? { connectionString: source } : source
	)
	handle.client.driver[kRegisterLibrary]?.(pkg.name, pkg.version)
	return new YdbDatabase(handle)
}
