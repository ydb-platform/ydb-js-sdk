import { linkSignals } from '@ydbjs/abortable'
import type { QueryClient, QueryExecutor, ResultSet } from '@ydbjs/query'
import { inQueryScope } from '@ydbjs/query/interop'
import { Effect, Semaphore, Stream } from 'effect'
import type { SqlConnection } from 'effect/sql'

import { bind } from './compiler.js'
import { clientError, sqlError } from './error.js'

type Connection = SqlConnection.Connection
type LeaseKind = 'statement' | 'reserve' | 'transaction'

function checkResult(multiple: boolean, truncated: boolean) {
	if (multiple)
		return clientError(
			'execute',
			'Expected a single YDB result set. Use .raw for multiple result sets.'
		)
	if (truncated)
		return clientError(
			'execute',
			'YDB truncated the result set. Use pagination to read all rows.'
		)
	return undefined
}

function rows<Row>(sets: readonly ResultSet<Row>[]): Row[] {
	let failure = checkResult(sets.length > 1, sets[0]?.truncated ?? false)
	if (failure) throw failure
	return sets[0]?.rows ?? []
}

function connection(executor: QueryExecutor, kind: LeaseKind): Connection {
	// Fibers can share a reserved session or transaction, but a YDB session
	// accepts only one RPC at a time. Streams keep the session until EOF.
	let permit = kind === 'statement' ? undefined : Semaphore.makeUnsafe(1)

	function request<A>(run: (signal: AbortSignal) => Promise<A>) {
		let effect = Effect.tryPromise({ try: run, catch: (cause) => sqlError(cause, 'execute') })
		return permit ? permit.withPermit(effect) : effect
	}

	let execute: Connection['execute'] = (text, params, transform) =>
		request(async (signal) => {
			let result = await executor.execute<[SqlConnection.Row]>(text, bind(params), { signal })
			let data = rows(result.resultSets)
			return transform ? transform(data) : data
		})

	let executeValues: Connection['executeValues'] = (text, params) =>
		request(async (signal) => {
			let result = await executor.execute<[unknown[]]>(text, bind(params), {
				signal,
				rowMode: 'array',
			})
			return rows(result.resultSets)
		})

	return {
		execute,
		executeUnprepared: execute,
		executeValues,
		executeValuesUnprepared: executeValues,
		executeRaw: (text, params) =>
			request((signal) => executor.execute(text, bind(params), { signal })),
		executeStream(text, params, transform) {
			let onError = (cause: unknown) => sqlError(cause, 'stream')
			let openStream = Effect.try({
				try: () => executor.stream(text, bind(params)),
				catch: onError,
			})
			return Stream.unwrap(
				Effect.map(openStream, (parts) => Stream.fromAsyncIterable(parts, onError))
			).pipe(
				Stream.flatMap((part) => {
					let failure = checkResult(part.resultSetIndex !== 0, part.truncated)
					if (failure) return Stream.fail(failure)
					return Stream.fromArray(transform ? transform(part.rows) : part.rows)
				})
			)
		},
	}
}

let rollback = new Error('Transaction rolled back by Effect SQL')
let retry = { budget: 1 }

type Transaction = {
	commit: (timeoutMs: number) => Promise<void>
	rollback: Effect.Effect<void>
}

let transactions = new WeakMap<Connection, Transaction>()

async function runTransaction(
	client: QueryClient,
	signal: AbortSignal,
	commitSignal: AbortSignal,
	hold: (executor: QueryExecutor) => Promise<void>
) {
	using linked = linkSignals(signal, commitSignal)
	await client.retryTransaction({ signal: linked.signal, retry }, hold)
}

// QueryClient owns the session until its callback settles. An Effect scope
// may issue several requests on it and must never replay that callback.
async function open(client: QueryClient, signal: AbortSignal, kind: LeaseKind) {
	if (inQueryScope(client)) {
		throw clientError(
			'acquire',
			'Use Effect SQL outside callbacks on the same YDB QueryClient.'
		)
	}
	let ready = Promise.withResolvers<QueryExecutor>()
	let end = Promise.withResolvers<void>()
	let hold = (executor: QueryExecutor) => {
		ready.resolve(executor)
		return end.promise
	}
	let controller = kind === 'transaction' ? new AbortController() : undefined
	let operation = controller
		? runTransaction(client, signal, controller.signal, hold)
		: client.retrySession({ signal, retry }, hold)

	// A failure before the callback must wake the acquirer. Once acquired,
	// statements and commit report their own errors. Cleanup only waits for release.
	let settled = operation.catch(ready.reject)
	let conn = connection(await ready.promise, kind)
	let release = Effect.promise(() => {
		if (!controller) end.resolve()
		else if (transactions.delete(conn)) end.reject(rollback)
		return settled
	})
	if (controller) {
		transactions.set(conn, {
			rollback: release,
			async commit(timeoutMs) {
				transactions.delete(conn)
				// Effect masks interruption during COMMIT, including outer timeouts.
				let timer = setTimeout(() => {
					controller.abort(
						new DOMException('YDB commit outcome is unknown.', 'TimeoutError')
					)
				}, timeoutMs)
				try {
					end.resolve()
					await operation
				} finally {
					clearTimeout(timer)
				}
			},
		})
	}
	return { conn, release }
}

export function acquire(client: QueryClient, kind: LeaseKind): SqlConnection.Acquirer {
	return Effect.acquireRelease(
		Effect.tryPromise({
			try: (signal) => open(client, signal, kind),
			catch: (cause) => sqlError(cause, kind === 'transaction' ? 'begin' : 'acquire'),
		}),
		(lease) => lease.release,
		{ interruptible: true }
	).pipe(Effect.map((lease) => lease.conn))
}

export function commitTransaction(conn: Connection, timeoutMs: number) {
	return Effect.tryPromise({
		try: () => transactions.get(conn)!.commit(timeoutMs),
		catch: (cause) => sqlError(cause, 'commit'),
	})
}

export function rollbackTransaction(conn: Connection) {
	return transactions.get(conn)!.rollback
}
