import { AsyncLocalStorage } from 'node:async_hooks'

import type { QueryClient, QueryExecutor, Transaction } from './client.js'
import type { SQLClient, TX } from './index.js'

interface Scope {
	client: QueryClient
	executor: QueryExecutor
	parent: Scope | undefined
}

let scopes = new AsyncLocalStorage<Scope>()

export function runInScope<T>(client: QueryClient, executor: QueryExecutor, callback: () => T): T {
	return scopes.run({ client, executor, parent: scopes.getStore() }, callback)
}

export function scopedExecutor(client: QueryClient): QueryExecutor | undefined {
	for (let scope = scopes.getStore(); scope; scope = scope.parent) {
		if (scope.client === client) {
			return scope.executor
		}
	}
	return undefined
}

export let clients = new WeakMap<SQLClient, QueryClient>()
export let transactions = new WeakMap<TX, Transaction>()
