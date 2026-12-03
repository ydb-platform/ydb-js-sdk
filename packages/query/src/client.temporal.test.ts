import { Temporal } from 'temporal-polyfill/implementation'
import { create } from '@bufbuild/protobuf'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import type { Value as WireValue } from '@ydbjs/api/value'
import { Driver } from '@ydbjs/core'
import { Timestamp, Timestamp64, TzTimestamp } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { QueryClient } from './client.js'
import { query } from './index.js'
import { startClientServer } from './client.fixtures.js'

type ProjectedRow = {
	value: { legacy: Temporal.Instant; wide: Temporal.Instant; zoned: Temporal.ZonedDateTime }
}

beforeEach(() => {
	vi.stubGlobal('Temporal', Temporal)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

function temporalRow() {
	return new Struct({
		legacy: new Timestamp(1_234_567n),
		wide: new Timestamp64(-1n),
		zoned: new TzTimestamp('2025-01-01T00:00:00.123456,UTC'),
	})
}

function startTemporalServer(value = temporalRow()) {
	let part = create(ExecuteQueryResponsePartSchema, {
		status: Status.SUCCESS,
		resultSet: {
			columns: [{ name: 'value', type: value.type.encode() }],
			rows: [{ items: [value.encode()] }],
		},
	})
	return startClientServer({
		async *executeQuery() {
			yield part
		},
	})
}

function expectTemporalRow(row: ProjectedRow) {
	expect(row.value.legacy).toBeInstanceOf(Temporal.Instant)
	expect(row.value.legacy.epochNanoseconds).toBe(1_234_567_000n)
	expect(row.value.wide).toBeInstanceOf(Temporal.Instant)
	expect(row.value.wide.epochNanoseconds).toBe(-1000n)
	expect(row.value.zoned).toBeInstanceOf(Temporal.ZonedDateTime)
	expect(row.value.zoned.toString()).toBe('2025-01-01T00:00:00.123456+00:00[UTC]')
}

test('transaction execution projects nested temporal columns', async (tc) => {
	using server = await startTemporalServer()
	await using client = new QueryClient(server.driver)
	let result = await client.retryTransaction({ signal: tc.signal }, (tx) =>
		tx.execute<[ProjectedRow]>('SELECT value')
	)
	expect(result.resultSets[0].rows).toHaveLength(1)
	expectTemporalRow(result.resultSets[0].rows[0]!)
})

test('the tagged facade projects nested temporal columns', async (tc) => {
	using server = await startTemporalServer()
	await using sql = query(server.driver)
	let result = await sql<[ProjectedRow]>`SELECT value`.signal(tc.signal)
	expect(result[0]).toHaveLength(1)
	expectTemporalRow(result[0][0]!)
})

test('non-temporal queries work without a global Temporal implementation', async (tc) => {
	vi.stubGlobal('Temporal', undefined)
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let result = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute('SELECT 1 AS id')
	)
	expect(result.resultSets[0]!.rows).toEqual([{ id: 1 }])
})

test('raw cells bypass Temporal lookup and ordinary results use the application polyfill at read time', async (tc) => {
	let value = temporalRow()
	using server = await startTemporalServer(value)
	vi.stubGlobal('Temporal', undefined)
	await using client = new QueryClient(server.driver)
	await using sql = query(client)
	let wire = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute<[{ value: WireValue }]>('SELECT value', {}, { raw: true })
	)
	expect(wire.resultSets[0].rows[0]!.value).toEqual(value.encode())
	expect(wire.resultSets[0].columns[0]!.type).toEqual(value.type.encode())
	expect(await sql`SELECT value`.raw().signal(tc.signal)).toEqual([[{ value: value.encode() }]])
	await expect(
		client.retrySession({ signal: tc.signal }, (session) => session.execute('SELECT value'))
	).rejects.toThrow(/Temporal/)

	vi.stubGlobal('Temporal', Temporal)
	let result = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute<[ProjectedRow]>('SELECT value')
	)
	expectTemporalRow(result.resultSets[0].rows[0]!)
})

test('QueryClient rejects non-object options', () => {
	using driver = new Driver('grpc://127.0.0.1:2136/local', {
		'ydb.sdk.enable_discovery': false,
	})
	for (let options of [null, true, []])
		expect(() => new QueryClient(driver, options as never)).toThrow(/options must be an object/)
})

test('the tagged facade accepts pool options only when creating a client', () => {
	using driver = new Driver('grpc://127.0.0.1:2136/local', { 'ydb.sdk.enable_discovery': false })
	using client = new QueryClient(driver)
	// @ts-expect-error The existing client already owns its pool.
	expect(() => query(client, { poolOptions: {} })).toThrow(/Configure options on QueryClient/)
})
