import { kRegisterLibrary } from '@ydbjs/core'
import {
	type QueryClientHandle,
	type QueryClientSource,
	acquireQueryClient,
} from '@ydbjs/query/interop'
import type { SQL } from 'drizzle-orm'
import { type YdbSelection, select } from './select.js'
import type { YdbTable } from './core.js'
import { insert, remove, update } from './mutations.js'
import pkg from '../package.json' with { type: 'json' }
import { type ExecuteOptions, Session } from './session.js'

export type { InsertBuilder, Mutation, UpdateSet } from './mutations.js'
export type { YdbSelect, YdbSelection } from './select.js'
export type { ExecuteOptions } from './session.js'

class YdbDatabase implements AsyncDisposable {
	#handle: QueryClientHandle
	#session: Session

	constructor(handle: QueryClientHandle) {
		this.#handle = handle
		this.#session = new Session(handle.client)
	}

	get $client() {
		return this.#handle.client
	}

	/** Returns native rows from one result set. A statement without results returns an empty array. */
	execute(query: SQL, options?: ExecuteOptions) {
		return this.#session.execute(query, options)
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

	close() {
		return this.#handle.close()
	}

	[Symbol.asyncDispose]() {
		return this.close()
	}
}

export type { YdbDatabase }

/** A string opens a driver and pool. An existing QueryClient or SQL tag keeps ownership of both. */
export function drizzle(source: string | QueryClientSource): YdbDatabase {
	let handle = acquireQueryClient(
		typeof source === 'string' ? { connectionString: source } : source
	)
	handle.client.driver[kRegisterLibrary]?.(pkg.name, pkg.version)
	return new YdbDatabase(handle)
}
