import { kRegisterLibrary } from '@ydbjs/core'
import { type QueryClientSource, acquireQueryClient } from '@ydbjs/query/interop'
import { Effect, Layer } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import pkg from '../package.json' with { type: 'json' }
import { compiler } from './compiler.js'
import { acquire, commitTransaction, rollbackTransaction } from './connection.js'
import { clientError, sqlError } from './error.js'

export type LayerOptions = QueryClientSource & {
	/** Maximum wait for a commit reply in milliseconds. Defaults to 30 seconds. */
	commitTimeoutMs?: number
}

function unsupportedSavepoint() {
	return Effect.fail(
		clientError('savepoint', 'YDB does not support nested transactions or savepoints.')
	)
}

/**
 * Provides Effect SQL on one YDB session pool. A connection string owns both the
 * driver and the pool. Passing a driver creates a pool. A QueryClient or SQL tag
 * shares its existing pool. The layer only closes what it creates.
 *
 * Bind values with interpolation, or use $__ydbjs_p1, $__ydbjs_p2, … in sql.unsafe.
 * The __ydbjs_p prefix is reserved in interpolated YQL. Use .raw for the full
 * QueryResult. For dialect-specific queries check sql.driver === 'ydb' or use
 * onDialectOrElse. Effect's exhaustive onDialect only covers its built-in drivers.
 *
 * Transactions run once and cannot nest.
 * Finish reading a stream before reusing its session. Stopping a transaction stream
 * early prevents commit. A missing commit reply leaves the write outcome unknown.
 */
export function layer(source: LayerOptions): Layer.Layer<SqlClient.SqlClient, SqlError> {
	return Layer.effect(
		SqlClient.SqlClient,
		Effect.gen(function* () {
			let { commitTimeoutMs = 30_000 } = source ?? {}
			if (
				!Number.isInteger(commitTimeoutMs) ||
				commitTimeoutMs <= 0 ||
				commitTimeoutMs > 2_147_483_647
			) {
				return yield* Effect.fail(
					clientError(
						'connect',
						'commitTimeoutMs must be an integer between 1 and 2147483647.'
					)
				)
			}
			let { client } = yield* Effect.acquireRelease(
				Effect.try({
					try: () => acquireQueryClient(source),
					catch: (cause) => sqlError(cause, 'connect'),
				}),
				(handle) => Effect.promise(() => handle.close())
			)
			client.driver[kRegisterLibrary](pkg.name, pkg.version)
			let spanAttributes = [
				['db.system.name', 'ydb'],
				['db.namespace', client.driver.database],
			] as const
			let sql = yield* SqlClient.make({
				driver: 'ydb',
				compiler,
				acquirer: acquire(client, 'statement'),
				transactionAcquirer: acquire(client, 'reserve'),
				spanAttributes,
			})
			// Share Effect's transaction context and afterCommit buffer. The SDK
			// begins the transaction while acquiring its session.
			let withTransaction = SqlClient.makeWithTransaction({
				transactionService: sql.transactionService,
				spanAttributes,
				acquireConnection: (restore) => restore(acquire(client, 'transaction')),
				begin: () => Effect.void,
				commit: (conn) => commitTransaction(conn, commitTimeoutMs),
				rollback: rollbackTransaction,
				savepoint: unsupportedSavepoint,
				rollbackSavepoint: unsupportedSavepoint,
			})
			return Object.assign(sql, {
				withTransaction,
				onDialect(): never {
					throw new TypeError(
						'Effect SQL has no YQL branch in onDialect. Use onDialectOrElse or sql.driver.'
					)
				},
				withoutTransforms: () => sql,
			})
		})
	).pipe(Layer.provide(Reactivity.layer))
}
