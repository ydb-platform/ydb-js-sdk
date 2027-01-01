import { channel } from 'node:diagnostics_channel'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { QueryClient, type SQLClient, query } from '@ydbjs/query'
import { Uint64 } from '@ydbjs/value/primitive'
import { Deferred, Effect, Exit, Fiber, Option, Schema, Stream } from 'effect'
import { SqlClient, SqlError, SqlSchema } from 'effect/sql'
import { expect, inject, test } from 'vitest'

import { layer } from '../src/index.js'

let connectionString = inject('connectionString')

async function runWithTable(
	signal: AbortSignal,
	program: (
		table: string,
		observer: SQLClient
	) => Effect.Effect<void, unknown, SqlClient.SqlClient>
) {
	using driver = new Driver(connectionString)
	await using observer = query(driver)
	let table = 'effect_' + crypto.randomUUID().replaceAll('-', '')
	let name = observer.identifier(table)
	try {
		await observer`CREATE TABLE ${name} (id Int32 NOT NULL, name Utf8, PRIMARY KEY (id))`.signal(
			signal
		)
		await Effect.runPromise(
			Effect.provide(program(table, observer), layer({ connectionString })),
			{
				signal,
			}
		)
		let [rows] = await observer`SELECT id, name FROM ${name} ORDER BY id`.signal(signal)
		return rows
	} finally {
		await observer`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(5000))
	}
}

test('standard SqlClient binds values, batches writes and decodes rows with SqlSchema', async ({
	signal,
}) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let users = sql(table)
			let find = SqlSchema.findOneOption({
				Request: Schema.Int,
				Result: Schema.Struct({ id: Schema.Int, name: Schema.String }),
				execute: (id) => sql`SELECT id, name FROM ${users} WHERE id = ${id}`,
			})

			let user = { id: 1, name: "O'Reilly $p1" }
			let [, selected] = yield* sql.batch([
				sql`UPSERT INTO ${users} ${sql.insert(user)}`,
				sql`SELECT id, name FROM ${users} WHERE name = ${user.name}`,
			])
			expect(selected).toEqual([user])
			yield* sql`UPDATE ${users} SET ${sql.update({ name: 'new' })} WHERE id = ${user.id}`
			expect(yield* find(user.id)).toEqual(Option.some({ id: 1, name: 'new' }))
			yield* sql`DELETE FROM ${users} WHERE id = ${user.id}`
			expect(yield* find(user.id)).toEqual(Option.none())
		})
	)
	expect(rows).toEqual([])
})

test('values preserve column order and raw retains all result sets', async ({ signal }) => {
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let id = new Uint64(2n ** 63n)
		let statement = sql`SELECT ${id} AS z, ${'second'} AS a`
		expect(yield* statement.values).toEqual([[2n ** 63n, 'second']])
		expect(yield* statement.valuesUnprepared).toEqual([[2n ** 63n, 'second']])
		expect(yield* statement.unprepared).toEqual([{ z: 2n ** 63n, a: 'second' }])
		let multiple = sql`SELECT 1 AS id; SELECT 2 AS id`
		expect(yield* multiple.raw).toMatchObject({
			resultSets: [
				{ rows: [{ id: 1 }], truncated: false },
				{ rows: [{ id: 2 }], truncated: false },
			],
		})
		expect(yield* Effect.flip(multiple)).toBeInstanceOf(SqlError.SqlError)
	})
	await Effect.runPromise(Effect.provide(program, layer({ connectionString })), { signal })
})

test('concurrent buffered statements share a single transaction and see its writes', async ({
	signal,
}) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let users = sql(table)
			let tx = Effect.gen(function* () {
				yield* sql`UPSERT INTO ${users} (id, name) VALUES (1, ${'pending'})`
				let [objects, values] = yield* Effect.all(
					[sql`SELECT id FROM ${users}`, sql`SELECT name FROM ${users}`.values],
					{ concurrency: 2 }
				)
				expect(objects).toEqual([{ id: 1 }])
				expect(values).toEqual([['pending']])
			})
			yield* sql.withTransaction(tx)
		})
	)
	expect(rows).toEqual([{ id: 1, name: 'pending' }])
})

test('driver errors retain YDB issues in the SqlError failure channel', async ({ signal }) => {
	using driver = new Driver(connectionString)
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let failure = yield* Effect.flip(sql`SELECT FROM`)
		expect(failure).toBeInstanceOf(SqlError.SqlError)
		expect(failure.reason.cause).toBeInstanceOf(YDBError)
		expect(failure.reason.cause).toMatchObject({
			issues: expect.arrayContaining([expect.anything()]),
		})
	})
	await Effect.runPromise(Effect.provide(program, layer({ driver })), { signal })
	await driver.ready(signal)
})

test('afterCommit runs once on success and a domain failure rolls back the transaction', async ({
	signal,
}) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let notifications: number[] = []
			let write = (id: number) =>
				Effect.gen(function* () {
					yield* sql`UPSERT INTO ${sql(table)} (id, name) VALUES (${id}, ${'item'})`
					yield* sql.afterCommit(
						Effect.sync(() => {
							notifications.push(id)
						})
					)
					expect(notifications).not.toContain(id)
				})
			yield* sql.withTransaction(write(1))
			let reason = { _tag: 'Rejected' }
			let rejected = write(2).pipe(Effect.andThen(Effect.fail(reason)))
			expect(yield* Effect.flip(sql.withTransaction(rejected))).toBe(reason)
			expect(notifications).toEqual([1])
		})
	)
	expect(rows).toEqual([{ id: 1, name: 'item' }])
})

test('unsupported nesting fails before the inner body and allows the outer transaction to continue', async ({
	signal,
}) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let nested = Effect.die(new Error('nested body started'))
			yield* sql.withTransaction(
				Effect.gen(function* () {
					let failure = yield* Effect.flip(sql.withTransaction(nested))
					expect(failure).toBeInstanceOf(SqlError.SqlError)
					yield* sql`UPSERT INTO ${sql(table)} (id, name) VALUES (1, ${'outer'})`
				})
			)
		})
	)
	expect(rows).toEqual([{ id: 1, name: 'outer' }])
})

test('a serialization conflict fails once without replaying the body or invoking afterCommit', async ({
	signal,
}) => {
	let rows = await runWithTable(signal, (table, other) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let users = sql(table)
			yield* sql`UPSERT INTO ${users} (id, name) VALUES (1, ${'initial'})`
			let attempts = 0
			let commits = 0
			let body = Effect.gen(function* () {
				attempts++
				yield* sql`SELECT name FROM ${users} WHERE id = 1`
				yield* sql.afterCommit(
					Effect.sync(() => {
						commits++
					})
				)
				// Invalidate the read lock from another session before committing a dependent write.
				yield* Effect.promise((writeSignal) =>
					other`UPDATE ${other.identifier(table)} SET name = ${'concurrent'} WHERE id = 1`.signal(
						writeSignal
					)
				)
				yield* sql`UPSERT INTO ${users} (id, name) VALUES (2, ${'dependent'})`
			})
			let failure = yield* Effect.flip(sql.withTransaction(body))
			expect(failure.reason).toBeInstanceOf(SqlError.SerializationError)
			expect(attempts).toBe(1)
			expect(commits).toBe(0)
		})
	)
	expect(rows).toEqual([{ id: 1, name: 'concurrent' }])
})

test('interrupting a transaction after a write discards its changes', async ({ signal }) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let written = yield* Deferred.make<void>()
			let body = Effect.gen(function* () {
				yield* sql`UPSERT INTO ${sql(table)} (id, name) VALUES (1, ${'cancelled'})`
				yield* Deferred.succeed(written, undefined)
				yield* Effect.never
			})
			let fiber = yield* sql.withTransaction(body).pipe(Effect.forkChild)
			yield* Effect.raceFirst(Deferred.await(written), Fiber.join(fiber))
			yield* Fiber.interrupt(fiber)
			expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
		})
	)
	expect(rows).toEqual([])
})

test('reserve holds the borrowed session while a queued transaction is interrupted', async ({
	signal,
}) => {
	using driver = new Driver(connectionString)
	await using queryClient = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	let program = Effect.scoped(
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let session = yield* sql.reserve
			expect(yield* session.execute('SELECT $ydbjs_p0 AS id', [1], undefined)).toEqual([
				{ id: 1 },
			])
			let queued = channel('ydb:query.session.waiter.enqueued')
			let waiting = Promise.withResolvers<void>()
			let notify = (event: unknown) => {
				if ((event as { driver: unknown }).driver === driver.identity) waiting.resolve()
			}
			queued.subscribe(notify)
			try {
				let tx = yield* sql.withTransaction(sql`SELECT 2`).pipe(Effect.forkChild)
				yield* Effect.raceFirst(
					Effect.promise(() => waiting.promise),
					Fiber.join(tx)
				)
				yield* Fiber.interrupt(tx)
				expect(Exit.hasInterrupts(yield* Fiber.await(tx))).toBe(true)
				expect(yield* session.executeValues('SELECT 3', [])).toEqual([[3]])
			} finally {
				queued.unsubscribe(notify)
			}
		})
	)
	await Effect.runPromise(Effect.provide(program, layer({ queryClient })), { signal })
	let next = await queryClient.retrySession({ signal }, (session) =>
		session.execute('SELECT 4 AS id')
	)
	expect(next.resultSets[0]?.rows).toEqual([{ id: 4 }])
})

test('streaming returns rows in order and early termination frees a single-session pool', async ({
	signal,
}) => {
	using driver = new Driver(connectionString)
	await using borrowed = query(driver, { poolOptions: { maxSize: 1 } })
	let program = Effect.gen(function* () {
		let sql = yield* SqlClient.SqlClient
		let statement = sql<{ id: number }>`
			SELECT id FROM AS_TABLE(ListMap(ListFromRange(0, 100), ($i) -> (<|id: $i|>))) ORDER BY id
		`
		expect(yield* Stream.runCollect(statement.stream)).toEqual(
			Array.from({ length: 100 }, (_, id) => ({ id }))
		)
		expect(yield* statement.stream.pipe(Stream.take(1), Stream.runCollect)).toEqual([{ id: 0 }])
		expect(yield* sql`SELECT 1 AS id`).toEqual([{ id: 1 }])
	})
	await Effect.runPromise(Effect.provide(program, layer({ sql: borrowed })), { signal })
	expect(await borrowed`SELECT 2 AS id`.signal(signal)).toEqual([[{ id: 2 }]])
})

test('stopping a transaction stream early prevents a partial commit', async ({ signal }) => {
	let rows = await runWithTable(signal, (table) =>
		Effect.gen(function* () {
			let sql = yield* SqlClient.SqlClient
			let body = Effect.gen(function* () {
				yield* sql`UPSERT INTO ${sql(table)} (id, name) VALUES (1, ${'partial'})`
				let read = sql`SELECT id FROM AS_TABLE(AsList(AsStruct(1 AS id), AsStruct(2 AS id)))`
				yield* read.stream.pipe(Stream.take(1), Stream.runDrain)
			})
			expect(yield* Effect.flip(sql.withTransaction(body))).toBeInstanceOf(SqlError.SqlError)
		})
	)
	expect(rows).toEqual([])
})
