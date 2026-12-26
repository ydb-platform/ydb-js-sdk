import { AsyncLocalStorage } from 'node:async_hooks'

import type { QueryClient, QueryExecutor, Transaction } from './client.js'
import type { SQLClient, TX } from './index.js'

interface Scope {
	client: QueryClient | undefined
	executor?: QueryExecutor
	parent: Scope | undefined
}

let scopes = new AsyncLocalStorage<Scope>()

// A raw callback and its transaction hooks own a lease without binding a SQL tag.
// Detached continuations can outlive that lease, so release the client on exit.
export class AttemptScope implements Scope, Disposable {
	client: QueryClient | undefined
	readonly parent = scopes.getStore()

	constructor(client: QueryClient) {
		this.client = client
	}

	run<A, T>(callback: (attempt: A) => T, attempt: A): T {
		return scopes.run(this, callback, attempt)
	}

	[Symbol.dispose]() {
		this.client = undefined
	}
}

/** An independent retry on the same client could commit separately or wait on its own lease. */
export function inQueryScope(client: QueryClient): boolean {
	for (let scope = scopes.getStore(); scope; scope = scope.parent) {
		if (scope.client === client) {
			return true
		}
	}

	return false
}

export function runInScope<T>(client: QueryClient, executor: QueryExecutor, callback: () => T): T {
	return scopes.run({ client, executor, parent: scopes.getStore() }, callback)
}

export function scopedExecutor(client: QueryClient): QueryExecutor | undefined {
	for (let scope = scopes.getStore(); scope; scope = scope.parent) {
		if (scope.client === client && scope.executor) {
			return scope.executor
		}
	}
	return undefined
}

export let clients = new WeakMap<SQLClient, QueryClient>()
export let transactions = new WeakMap<TX, Transaction>()
