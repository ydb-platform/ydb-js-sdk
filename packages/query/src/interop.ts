import { Driver, type DriverOptions } from '@ydbjs/core'

import { QueryClient, type Transaction } from './client.js'
import { clients, transactions } from './ctx.js'
import type { SQLClient, TX } from './index.js'
import { Fragment, yql } from './yql.js'

/** Bind a complete fragment for QueryExecutor.execute() or stream() without acquiring a session. */
export function compileFragment(statement: Fragment) {
	if (!(statement instanceof Fragment)) {
		throw new TypeError('Expected a fragment from the shared @ydbjs/query installation')
	}

	return yql`${statement}`
}

/** Integrations accept exactly one source. Only a new driver takes driver options. */
export type QueryClientSource =
	| {
			connectionString: string
			driverOptions?: DriverOptions
			driver?: never
			queryClient?: never
			sql?: never
	  }
	| {
			driver: Driver
			driverOptions?: never
			connectionString?: never
			queryClient?: never
			sql?: never
	  }
	| {
			queryClient: QueryClient
			driverOptions?: never
			connectionString?: never
			driver?: never
			sql?: never
	  }
	| {
			sql: SQLClient
			driverOptions?: never
			connectionString?: never
			driver?: never
			queryClient?: never
	  }

export interface QueryClientHandle extends AsyncDisposable {
	readonly client: QueryClient
	/** Close the owned pool before the owned driver. Borrowed resources stay open. */
	close(): Promise<void>
}

/** Invalid source selection. Driver construction errors retain their own types. */
export class QueryClientSourceError extends TypeError {
	override name = 'QueryClientSourceError'
}

function clientOfTag(sql: SQLClient): QueryClient {
	let client = clients.get(sql)
	if (!client) {
		throw new QueryClientSourceError('Expected the SQL tag returned by query().')
	}
	return client
}

function clientOfInstance(client: QueryClient): QueryClient {
	if (!(client instanceof QueryClient)) {
		throw new QueryClientSourceError(
			'Expected a QueryClient from the shared @ydbjs/query installation'
		)
	}
	return client
}

/** Borrow a client without taking ownership or opening another pool. */
export function queryClientOf(source: SQLClient | QueryClient): QueryClient {
	return typeof source === 'function' ? clientOfTag(source) : clientOfInstance(source)
}

/** Hold the handle for the lifetime of the integration and close it after its last operation. */
export function acquireQueryClient(source: QueryClientSource): QueryClientHandle {
	if (source === null || typeof source !== 'object') {
		throw new QueryClientSourceError('Expected query client options')
	}
	let { connectionString, driverOptions, driver, queryClient, sql } = source
	if (
		[connectionString, driver, queryClient, sql].filter((value) => value !== undefined)
			.length !== 1
	) {
		throw new QueryClientSourceError(
			'Provide exactly one of connectionString, driver, queryClient or sql'
		)
	}
	if (driverOptions !== undefined && connectionString === undefined) {
		throw new QueryClientSourceError('driverOptions requires connectionString')
	}
	if (sql !== undefined) {
		return borrowed(clientOfTag(sql))
	}
	if (queryClient !== undefined) {
		return borrowed(clientOfInstance(queryClient))
	}

	let ownedDriver: Driver | undefined
	if (connectionString !== undefined) {
		if (typeof connectionString !== 'string' || !connectionString.trim()) {
			throw new QueryClientSourceError('Expected a non-empty connectionString')
		}
		ownedDriver = new Driver(connectionString, driverOptions)
		driver = ownedDriver
	} else if (!(driver instanceof Driver)) {
		throw new QueryClientSourceError(
			'Expected a Driver from the shared @ydbjs/core installation'
		)
	}

	let client: QueryClient
	try {
		client = new QueryClient(driver)
	} catch (error) {
		ownedDriver?.close()
		throw error
	}

	let closing: Promise<void> | undefined
	async function finish() {
		try {
			await client.close()
		} finally {
			ownedDriver?.close()
		}
	}
	function close() {
		return (closing ??= finish())
	}
	return { client, close, [Symbol.asyncDispose]: close }
}

function borrowed(client: QueryClient): QueryClientHandle {
	return { client, close: released, [Symbol.asyncDispose]: released }
}

function released() {
	return Promise.resolve()
}

/** Resolve the original transaction for a single sql.begin() or sql.transaction() attempt. */
export function transactionOf(tx: TX): Transaction {
	let transaction = transactions.get(tx)
	if (!transaction) {
		throw new TypeError('Expected a transaction tag from sql.begin() or sql.transaction().')
	}
	return transaction
}

export { inQueryScope } from './ctx.js'
export { parameterName } from './yql.js'
