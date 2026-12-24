import { expect, test, vi } from 'vitest'
import * as assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { Type_PrimitiveTypeId as TypeId } from '@ydbjs/api/value'
import { kRegisterLibrary } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { Uint16 } from '@ydbjs/value/primitive'
import { YdbDriver, YdbRetryableQueryError, drizzle } from '../index.ts'
import {
	resultPart,
	startClientServer,
	statusPart,
} from '../../../../packages/query/src/client.fixtures.ts'
import pkg from '../../package.json' with { type: 'json' }

test('closes the owned pool and registers borrowed drivers and clients', async (tc) => {
	using server = await startClientServer()
	let ready = vi.spyOn(server.driver, 'ready')
	let register = vi.spyOn(server.driver, kRegisterLibrary)
	let adapter = drizzle(server.driver).$client

	await adapter.ready(tc.signal)
	await adapter.close()

	expect(ready).toHaveBeenCalledWith(tc.signal)
	expect(adapter.client.closed).toBe(true)

	await using client = new QueryClient(server.driver)
	let db = drizzle(client)

	await db.$client.close()
	let result = await client.retrySession({ signal: tc.signal }, (session) => {
		return session.execute('SELECT 1')
	})

	expect(result.resultSets[0]?.rows).toEqual([{ id: 1 }])
	expect(register.mock.calls).toEqual([
		['@ydbjs/drizzle-adapter', pkg.version],
		['@ydbjs/drizzle-adapter', pkg.version],
	])
})

test('reads current standalone parameters on every attempt and preserves row modes and metadata', async () => {
	let bytes = Buffer.from([1, 2])
	let id = new Uint16(12)
	let params = [bytes, id, 'Rainbow']
	let attempts = 0
	using server = await startClientServer({
		async *executeQuery() {
			if (++attempts === 1) {
				bytes.fill(0)
				id.type.encode().type = { case: 'typeId', value: TypeId.INT32 }
				id.encode().value = { case: 'int32Value', value: 99 }
				params[2] = 'Rose'
				yield statusPart(Status.ABORTED)
			} else {
				yield resultPart([7])
			}
		},
	})
	await using client = new QueryClient(server.driver)
	let driver = new YdbDriver(client)
	let text = 'SELECT $p0, $p1, $p2'

	let result = await driver.execute(text, params, 'execute')
	let values = await driver.execute('SELECT 7', [], 'all', { arrayMode: true, typings: ['none'] })

	expect(driver.client).toBe(client)
	expect(server.executions).toHaveLength(3)

	for (let request of server.executions.slice(0, 2)) {
		expect(request.query).toMatchObject({ case: 'queryContent', value: { text } })
		expect(Object.keys(request.parameters)).toEqual(['$p0', '$p1', '$p2'])
	}

	expect(server.executions[0]?.parameters).toMatchObject({
		$p0: {
			type: { type: { case: 'typeId', value: TypeId.STRING } },
		},
		$p1: {
			type: { type: { case: 'typeId', value: TypeId.UINT16 } },
			value: { value: { case: 'uint32Value', value: 12 } },
		},
		$p2: {
			type: { type: { case: 'typeId', value: TypeId.UTF8 } },
			value: { value: { case: 'textValue', value: 'Rainbow' } },
		},
	})
	let firstBytes = server.executions[0]?.parameters.$p0?.value?.value
	assert.ok(firstBytes?.case === 'bytesValue')
	expect(Array.from(firstBytes.value)).toEqual([1, 2])

	expect(server.executions[1]?.parameters).toMatchObject({
		$p0: {
			type: { type: { case: 'typeId', value: TypeId.STRING } },
		},
		$p1: {
			type: { type: { case: 'typeId', value: TypeId.INT32 } },
			value: { value: { case: 'int32Value', value: 99 } },
		},
		$p2: {
			type: { type: { case: 'typeId', value: TypeId.UTF8 } },
			value: { value: { case: 'textValue', value: 'Rose' } },
		},
	})
	let retryBytes = server.executions[1]?.parameters.$p0?.value?.value
	assert.ok(retryBytes?.case === 'bytesValue')
	expect(Array.from(retryBytes.value)).toEqual([0, 0])

	expect(Object.getPrototypeOf(result.rows[0])).toBe(null)
	expect(result).toEqual({
		rows: [{ id: 7 }],
		rowCount: 1,
		command: 'execute',
		meta: { arrayMode: false, typings: undefined },
	})
	expect(values).toEqual({
		rows: [[7]],
		rowCount: 1,
		command: 'all',
		meta: { arrayMode: true, typings: ['none'] },
	})
})

test('replays the whole transaction when a root statement aborts', async () => {
	let statements = 0
	using server = await startClientServer({
		async *executeQuery() {
			yield ++statements === 2 ? statusPart(Status.ABORTED) : resultPart([1])
		},
	})
	await using client = new QueryClient(server.driver, {
		poolOptions: { maxSize: 1, waitQueueFactor: 0 },
	})
	let db = drizzle(client)
	let callbacks = 0

	await db.transaction(async (tx) => {
		callbacks++
		await tx.execute(sql`SELECT 1`)
		await db.execute(sql`SELECT 2`)
	})

	expect(callbacks).toBe(2)
	expect(server.begins).toHaveLength(2)
	expect(server.rollbacks).toHaveLength(1)
	expect(server.commits).toHaveLength(1)

	let rolledBack = server.rollbacks[0]!.txId
	let committed = server.commits[0]!.txId
	expect(rolledBack).not.toBe(committed)
	expect(
		server.executions.map((request) => {
			return request.txControl?.txSelector
		})
	).toEqual(
		[rolledBack, rolledBack, committed, committed].map((value) => {
			return { case: 'txId', value }
		})
	)
})

test.for([undefined, false])(
	'read-only transactions with idempotent=%s preserve an uncertain outcome',
	async (idempotent) => {
		let statements = 0
		using server = await startClientServer({
			async *executeQuery() {
				yield ++statements === 1 ? statusPart(Status.UNDETERMINED) : resultPart([1])
			},
		})
		await using client = new QueryClient(server.driver)
		let db = drizzle(client)

		let transaction = db.transaction(
			(tx) => {
				return tx.execute(sql`SELECT 1`)
			},
			{
				accessMode: 'read only',
				...(idempotent === undefined ? {} : { idempotent }),
			}
		)

		await expect(transaction).rejects.toBeInstanceOf(YdbRetryableQueryError)
		expect(
			server.begins.map((request) => {
				return request.txSettings?.txMode.case
			})
		).toEqual(['snapshotReadOnly'])
		expect(server.commits).toHaveLength(0)
	}
)

test('rejects with the original Drizzle error after the callback catches a failed statement', async () => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.BAD_REQUEST)
		},
	})
	await using client = new QueryClient(server.driver)
	let db = drizzle(client)
	let statementError: unknown

	let operation = db.transaction(async (tx) => {
		try {
			await tx.execute(sql`SELECT ${42}`)
		} catch (error) {
			statementError = error
		}
	})

	let terminalError = await operation.catch((error: unknown) => {
		return error
	})

	expect(statementError).toBeInstanceOf(DrizzleQueryError)
	expect(terminalError).toBe(statementError)
	expect(terminalError).toMatchObject({
		query: 'SELECT $p0',
		params: [42],
		cause: { code: Status.BAD_REQUEST },
	})
	expect(server.rollbacks).toHaveLength(1)
	expect(server.commits).toHaveLength(0)
})

test('a one-attempt transaction returns the aborted statement to the caller', async (tc) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.ABORTED)
		},
	})
	await using client = new QueryClient(server.driver)
	let db = drizzle(client)

	let operation = db.transaction(
		(tx) => {
			return tx.execute(sql`SELECT 1`)
		},
		{
			signal: tc.signal,
			retry: { budget: 1 },
		}
	)

	await expect(operation).rejects.toBeInstanceOf(YdbRetryableQueryError)
	expect(server.begins).toHaveLength(1)
	expect(server.rollbacks).toHaveLength(1)
})

test('preserves application errors wrapping a failed statement', async () => {
	let statements = 0
	using server = await startClientServer({
		async *executeQuery() {
			yield ++statements === 1 ? statusPart(Status.ABORTED) : resultPart([1])
		},
	})
	await using client = new QueryClient(server.driver)
	let db = drizzle(client)
	let statementError: unknown
	let applicationError: DrizzleQueryError | undefined

	let operation = db.transaction(async (tx) => {
		try {
			await tx.execute(sql`SELECT 1`)
		} catch (error) {
			statementError = error
			applicationError = new DrizzleQueryError(
				'application query',
				[],
				(error as DrizzleQueryError).cause
			)
			throw applicationError
		}
	})

	let caught = await operation.catch((error: unknown) => {
		return error
	})

	expect(statementError).toBeInstanceOf(YdbRetryableQueryError)
	expect(applicationError).toBeInstanceOf(DrizzleQueryError)
	expect(caught).toBe(applicationError)
	expect(server.begins).toHaveLength(1)
})

test('rejects a truncated result even when earlier parts were complete', async () => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([1])
			let last = resultPart([2])
			last.resultSet!.truncated = true
			yield last
		},
	})
	await using client = new QueryClient(server.driver)
	await expect(new YdbDriver(client).execute('SELECT id FROM items', [], 'all')).rejects.toThrow(
		/truncated/
	)
})

test('rejects multi-result-set responses', async () => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([1], 0)
			yield resultPart([2], 1)
		},
	})
	await using client = new QueryClient(server.driver)
	let driver = new YdbDriver(client)

	await assert.rejects(driver.execute('select 1; select 2', [], 'execute'), /2 result sets/)
})

test('rejects SQL tags, callbacks and custom executors before opening a session', async () => {
	using server = await startClientServer()
	await using sqlTag = query(server.driver)
	let execute = vi.fn(async () => ({ rows: [] }))
	for (let source of [
		sqlTag,
		{ sql: sqlTag },
		execute,
		{ execute },
		{ client: { execute } },
		{ connectionString: 'grpc://localhost:2136/local', client: { execute } },
	]) {
		// @ts-expect-error JavaScript callers must also get an error at construction.
		expect(() => drizzle(source)).toThrow(/Driver, QueryClient, or connection string/)
	}
	expect(execute).not.toHaveBeenCalled()
	expect(server.createCount).toBe(0)
	expect('fromCallback' in YdbDriver).toBe(false)
})

test('closing a Drizzle pool waits for the last statement before closing its driver', async ({
	signal,
}) => {
	let started = Promise.withResolvers<void>()
	let resume = Promise.withResolvers<void>()
	using server = await startClientServer({
		async *executeQuery() {
			started.resolve()
			await resume.promise
			yield resultPart([1])
		},
	})
	let db = drizzle({
		connectionString: server.driver.cs.href,
		driverOptions: { 'ydb.sdk.enable_discovery': false },
	})
	let reading = db.execute(sql`SELECT 1`)
	await Promise.race([started.promise, reading])
	let closing = db.$client.close()
	try {
		expect(db.$client.close()).toBe(closing)
		await db.$client.driver.ready(signal)
		expect(server.deleted).toEqual([])
	} finally {
		resume.resolve()
	}
	await expect(reading).resolves.toEqual([{ id: 1 }])
	await closing
	expect(server.deleted).toHaveLength(1)
	await expect(db.$client.driver.ready(signal)).rejects.toThrow(/closed/)
})

test('Drizzle does not acquire a second session from an enclosing SQL callback', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver, {
		poolOptions: { maxSize: 1, waitQueueFactor: 0 },
	})
	let tag = query(client)
	let db = drizzle(client)
	await tag.do({ signal }, async () => {
		await expect(db.execute(sql`SELECT 1`)).rejects.toMatchObject({
			cause: expect.objectContaining({ message: expect.stringContaining('sql.do()') }),
		})
	})
	await tag.begin({ signal }, async () => {
		await expect(db.transaction(async () => 1)).rejects.toThrow(/sql.begin/)
	})
	expect(server.executions).toHaveLength(0)
	expect(server.begins).toHaveLength(1)
	await db.$client.close()
	await tag`SELECT 1`.signal(signal)
	expect(server.createCount).toBe(1)
})
