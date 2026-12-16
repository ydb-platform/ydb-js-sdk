import type { QueryClient, Transaction } from './client.js'
import { clients, scopedExecutor, transactions } from './ctx.js'
import type { SQLClient, TX } from './index.js'

/** Borrow the pool behind a SQL tag. Its creator retains ownership. */
export function queryClientOf(sql: SQLClient): QueryClient {
	let client = clients.get(sql)
	if (!client) {
		throw new TypeError('Expected the SQL tag returned by query().')
	}
	return client
}

/** Resolve the original transaction for a single sql.begin() or sql.transaction() attempt. */
export function transactionOf(tx: TX): Transaction {
	let transaction = transactions.get(tx)
	if (!transaction) {
		throw new TypeError('Expected a transaction tag from sql.begin() or sql.transaction().')
	}
	return transaction
}

/** Starting an independent retry here could commit separately or wait on the caller's own lease. */
export function inQueryScope(client: QueryClient): boolean {
	return scopedExecutor(client) !== undefined
}
