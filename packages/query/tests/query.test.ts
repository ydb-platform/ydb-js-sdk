import { afterAll, expect, inject, test } from 'vitest'
import { tracingChannel } from 'node:diagnostics_channel'

import type { Metadata } from 'nice-grpc'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { TZDate } from '@date-fns/tz'
import { fromJs } from '@ydbjs/value'
import { List } from '@ydbjs/value/list'
import { Optional } from '@ydbjs/value/optional'
import { Interval, TzTimestamp, Uint64, Uint64Type } from '@ydbjs/value/primitive'

import { query } from '../src/index.js'
import { SessionBusyError } from '../src/session.js'

type NumberRow = { id: number }

function collectTrace(name: string): {
	start: object[]
	asyncEnd: object[]
	error: (object & { error: unknown })[]
} & Disposable {
	let ch = tracingChannel(name)
	let start: object[] = []
	let asyncEnd: object[] = []
	let error: (object & { error: unknown })[] = []
	let handlers = {
		start: (ctx: any) => start.push({ ...ctx }),
		asyncEnd: (ctx: any) => asyncEnd.push({ ...ctx }),
		error: (ctx: any) => error.push({ ...ctx }),
	}
	ch.subscribe(handlers as any)
	return {
		start,
		asyncEnd,
		error,
		[Symbol.dispose]() {
			ch.unsubscribe(handlers as any)
		},
	}
}

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})
afterAll(() => driver.close())
await driver.ready()

test('executes simple query', async () => {
	await using sql = query(driver)

	expect(await sql`SELECT 1 AS id`).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('emits trailing metadata after a query completes', async (tc) => {
	await using sql = query(driver)
	let trailers: Metadata[] = []
	let statement = sql`SELECT 1 AS id`.signal(tc.signal)
	statement.on('metadata', (metadata) => trailers.push(metadata))

	await statement

	expect(trailers).toHaveLength(1)
	expect(trailers[0]!.get('x-ydb-consumed-units')).toEqual(expect.any(String))
})

test('executes query with parameters', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT ${1} AS id`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('executes query with named parameters', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT $param1 as id`.parameter('param1', fromJs(1))
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('binds JavaScript scalars, records and lists alongside explicit YDB types', async ({
	signal,
}) => {
	await using sql = query(driver)
	let statement =
		sql`SELECT $id AS id, $book.title AS title, $labels AS labels, $unsigned AS u, ($empty IS NULL) AS missing`
			.param('id', -1)
			.parameter('$id', 42)
			.parameter('book', { type: 'paper', title: 'sample' })
			.param('labels', ['reader', 'writer'])
			.parameter('unsigned', new Uint64(2n ** 63n))
			.param('empty', new Optional(null, new Uint64Type()))
			.parameter('unused', null)

	expect(statement.text).toContain('DECLARE $unused AS Null;')
	statement.param('$unused', undefined)

	expect(statement.text).toContain('DECLARE $id AS Int32;')
	expect(statement.text).not.toContain('$unused')
	expect(await statement.values().signal(signal)).toEqual([
		[[42, 'sample', ['reader', 'writer'], 2n ** 63n, true]],
	])
})

test('executes query with named parameters and types', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT $param1 as id`.parameter('param1', new Uint64(1n))
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1n,
		    },
		  ],
		]
	`)
})

test('executes query with multiple parameters', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT $param1 as id, ${'Neo'} as name`.parameter(
		'param1',
		fromJs(1)
	)
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		      "name": "Neo",
		    },
		  ],
		]
	`)
})

test('executes query with multiple result sets', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT 1 AS id; SELECT 2 AS id`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		  [
		    {
		      "id": 2,
		    },
		  ],
		]
	`)
})

test('executes query with multiple result sets and parameters', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT $param1 AS id; SELECT $param2 AS id`
		.parameter('param1', fromJs(1))
		.parameter('param2', fromJs(2))

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		  [
		    {
		      "id": 2,
		    },
		  ],
		]
	`)
})

test('executes query with CAST', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT CAST($param1 as Uint64) AS id`.parameter('param1', fromJs(1))

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1n,
		    },
		  ],
		]
	`)
})

test('executes query with typed value', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT ${new Uint64(1n)} AS id`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1n,
		    },
		  ],
		]
	`)
})

test('executes query with optional value', async () => {
	await using sql = query(driver)

	let resultSets =
		await sql`SELECT CAST(${new Optional(null, new Uint64Type())} AS Uint64?) AS id`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": null,
		    },
		  ],
		]
	`)
})

test('executes query with table parameter using AS_TABLE', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT * FROM AS_TABLE(${[{ id: 1, name: 'Neo' }]})`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		      "name": "Neo",
		    },
		  ],
		]
	`)
})

test('AS_TABLE preserves explicit list rows with different JS key order', async ({ signal }) => {
	await using sql = query(driver)
	let rows = new List(fromJs({ qty: 120, id: 1 }), fromJs({ id: 2, qty: 3 }))
	let [result] = await sql`SELECT * FROM AS_TABLE(${rows}) ORDER BY id`.signal(signal)
	expect(result).toEqual([
		{ id: 1, qty: 120 },
		{ id: 2, qty: 3 },
	])
})

test('executes query with list of structs', async () => {
	await using sql = query(driver)

	let resultSets = await sql`SELECT * FROM AS_TABLE(${[
		{ id: 1, name: 'Neo' },
		{ id: 2, name: 'Morpheus', program: true },
	]})`
	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		      "name": "Neo",
		      "program": null,
		    },
		    {
		      "id": 2,
		      "name": "Morpheus",
		      "program": true,
		    },
		  ],
		]
	`)
})

test('executes simple transaction', async () => {
	await using sql = query(driver)

	let resultSets = await sql.begin(async (tx) => {
		return await tx`SELECT 1 AS id`
	})

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('executes transaction with parameters', async () => {
	await using sql = query(driver)

	let resultSets = await sql.begin(async (tx) => {
		return await tx`SELECT ${1} AS id`
	})

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('executes transaction with multiple queries', async () => {
	await using sql = query(driver)

	let resultSets = await sql.begin(async (tx) => {
		let resultSets = await tx`SELECT 1 AS id;`

		return await tx`SELECT * from AS_TABLE(${resultSets[0]})`
	})

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
})

test('works with custom session pool size', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 2 } })

	let result1 = await sql`SELECT 1 AS id`
	let result2 = await sql`SELECT 2 AS id`

	expect(result1).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		    },
		  ],
		]
	`)
	expect(result2).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 2,
		    },
		  ],
		]
	`)
})

test('reuses sessions from pool', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 1 } })

	let result1 = await sql`SELECT 1 AS id`
	let result2 = await sql`SELECT 2 AS id`
	let result3 = await sql`SELECT 3 AS id`

	expect(result1).toEqual([[{ id: 1 }]])
	expect(result2).toEqual([[{ id: 2 }]])
	expect(result3).toEqual([[{ id: 3 }]])
})

test('handles concurrent queries with limited pool', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 3 } })

	let results = await Promise.all(
		Array.from({ length: 10 }, (_, i) => sql`SELECT ${i + 1} AS id`)
	)

	expect(results).toHaveLength(10)
	results.forEach((result, i) => {
		expect(result).toEqual([[{ id: i + 1 }]])
	})
})

test('releases sessions back to pool after query', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 1 } })

	let result1 = await sql`SELECT 1 AS id`
	expect(result1).toEqual([[{ id: 1 }]])

	let result2 = await sql`SELECT 2 AS id`
	expect(result2).toEqual([[{ id: 2 }]])

	let result3 = await sql`SELECT 3 AS id`
	expect(result3).toEqual([[{ id: 3 }]])
})

test('handles session pool with transactions', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 1 } })

	let result = await sql.begin(async (tx) => {
		let r1 = await tx`SELECT 1 AS id`
		let r2 = await tx`SELECT 2 AS id`
		return [r1, r2]
	})

	expect(result).toEqual([[[{ id: 1 }]], [[{ id: 2 }]]])
})

test('handles multiple concurrent transactions', async () => {
	await using sql = query(driver, { poolOptions: { maxSize: 2 } })

	let results = await Promise.all([
		sql.begin(async (tx) => {
			let r1 = await tx`SELECT 1 AS id`
			let r2 = await tx`SELECT 2 AS id`
			return [r1, r2]
		}),
		sql.begin(async (tx) => {
			let r1 = await tx`SELECT 3 AS id`
			let r2 = await tx`SELECT 4 AS id`
			return [r1, r2]
		}),
		sql.begin(async (tx) => {
			let r1 = await tx`SELECT 5 AS id`
			let r2 = await tx`SELECT 6 AS id`
			return [r1, r2]
		}),
	])

	expect(results[0]).toEqual([[[{ id: 1 }]], [[{ id: 2 }]]])
	expect(results[1]).toEqual([[[{ id: 3 }]], [[{ id: 4 }]]])
	expect(results[2]).toEqual([[[{ id: 5 }]], [[{ id: 6 }]]])
})

test('rejects parallel statements inside a single transaction with SessionBusyError', async () => {
	await using sql = query(driver)

	// Two `tx` calls without `await` between them — same session, parallel.
	// YDB sessions are single-threaded; the SDK must surface this eagerly.
	// The tx runner wraps the body's error into `Error('Transaction failed.',
	// { cause })`, so we assert against the cause chain.
	let caught: unknown
	try {
		await sql.begin(async (tx) => {
			return await Promise.all([tx`SELECT 1 AS a`, tx`SELECT 2 AS b`])
		})
	} catch (err) {
		caught = err
	}

	expect(caught).toBeInstanceOf(Error)
	expect((caught as Error).cause).toBeInstanceOf(SessionBusyError)
})

test('emits tracing:ydb:query.begin and query.commit on a successful transaction', async () => {
	await using sql = query(driver)

	using begin = collectTrace('tracing:ydb:query.begin')
	using commit = collectTrace('tracing:ydb:query.commit')

	await sql.begin(async (tx) => {
		await tx`SELECT 1 AS a`
	})

	expect(begin.start).toHaveLength(1)
	expect(begin.asyncEnd).toHaveLength(1)
	expect(begin.error).toHaveLength(0)
	expect(begin.start[0]).toMatchObject({ isolation: 'serializableReadWrite' })

	expect(commit.start).toHaveLength(1)
	expect(commit.asyncEnd).toHaveLength(1)
	expect(commit.error).toHaveLength(0)
	let cstart = commit.start[0] as any
	expect(typeof cstart.sessionId).toBe('string')
	expect(typeof cstart.txId).toBe('string')
})

test('emits tracing:ydb:query.rollback when the transaction body throws', async () => {
	await using sql = query(driver)

	using rollback = collectTrace('tracing:ydb:query.rollback')

	await expect(
		sql.begin(async (tx) => {
			await tx`SELECT 1`
			throw new Error('boom')
		})
	).rejects.toThrow(/Transaction failed|boom/)

	// rollback is fire-and-forget; give the RPC a moment to settle so its
	// asyncEnd lands before we assert.
	await new Promise((r) => setTimeout(r, 50))

	expect(rollback.start.length).toBeGreaterThanOrEqual(1)
	expect(rollback.start[0]).toMatchObject({})
	let rstart = rollback.start[0] as any
	expect(typeof rstart.sessionId).toBe('string')
	expect(typeof rstart.txId).toBe('string')
})

test('do executes tagged queries inside its callback session scope', async (tc) => {
	await using sql = query(driver)

	let result = await sql.do({ signal: tc.signal }, async (signal) => {
		expect(signal.aborted).toBe(false)

		let [[first]] = await sql<[NumberRow]>`SELECT 1 AS id`
		let [[second]] = await sql<[NumberRow]>`SELECT 2 AS id`

		return first!.id + second!.id
	})

	expect(result).toBe(3)
})

test('executes a query built from sql.identifier/fragment/unsafe/join against real YDB', async () => {
	await using sql = query(driver)

	let filter = sql.join(
		[
			sql.fragment`${sql.identifier('id')} = ${1}`,
			sql.fragment`${sql.identifier('name')} = ${'Neo'}`,
		],
		' AND '
	)

	let resultSets = await sql`
		SELECT * FROM AS_TABLE(${[{ id: 1, name: 'Neo' }]})
		WHERE ${filter} ${sql.unsafe('ORDER BY id')}
	`

	expect(resultSets).toMatchInlineSnapshot(`
		[
		  [
		    {
		      "id": 1,
		      "name": "Neo",
		    },
		  ],
		]
	`)
})

test('a retryable close hook error cannot replay a committed transaction', async ({ signal }) => {
	await using sql = query(driver)
	let attempts = 0
	let cause = new YDBError(StatusIds_StatusCode.ABORTED, [])

	let result = sql.transaction({ signal }, async (tx) => {
		attempts++
		await tx`SELECT 1`
		tx.onClose((committed) => {
			if (committed && attempts === 1) throw cause
		})
	})

	await expect(result).rejects.toMatchObject({ committed: true, cause })
	expect(attempts).toBe(1)
})

test('overlapping transactions keep their own id and hooks', async ({ signal }) => {
	await using sql = query(driver)
	await sql.transaction({ signal }, async (outer) => {
		let original = outer.transactionId
		let closed: string[] = []
		await sql.transaction({ signal }, async (inner) => {
			expect(outer.transactionId).toBe(original)
			expect(inner.transactionId).not.toBe(original)
			outer.onClose(() => {
				closed.push('outer')
			})
			inner.onClose(() => {
				closed.push('inner')
			})
		})
		expect(closed).toEqual(['inner'])
	})
})

test('round-trips an interval, a double list and a fractional timestamp through YDB', async ({
	signal,
}) => {
	await using sql = query(driver)
	let elapsed = new Interval(-(2 ** 32))
	let samples = fromJs(new Float64Array([16777217]))
	let instant = new TzTimestamp(TZDate.tz('UTC', 2025, 0, 1, 0, 0, 0, 1))

	let result =
		await sql`SELECT ${elapsed} AS elapsed, ${samples} AS samples, CAST(${instant} AS Timestamp) AS instant`.signal(
			signal
		)

	expect(result).toEqual([
		[
			{
				elapsed: -(2 ** 32),
				samples: [16777217],
				instant: new Date('2025-01-01T00:00:00.001Z'),
			},
		],
	])
})
