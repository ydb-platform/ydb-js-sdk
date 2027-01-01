import { create } from '@bufbuild/protobuf'
import { expect, test, vi } from 'vitest'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { DescribeTableResultSchema } from '@ydbjs/api/table'
import { query } from '@ydbjs/query'
import { Bool, BoolType, Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'

import { startClientServer, statusPart } from '../../query/src/client.fixtures.ts'
import { SearchCollection } from './index.ts'
import { mockTables } from './table.fixtures.ts'

let definition = {
	table: 'passages',
	primaryKey: ['id'] as const,
	fields: { id: new Uint64Type(), source: new Utf8Type(), body: new Utf8Type() },
}

let first = { id: 1n, source: 'docs', body: 'first' }
let replacement = { filter: { source: 'docs' }, records: [first], maxRows: 2 }

function scalarResult(value: bigint, name = 'affected') {
	return create(ExecuteQueryResponsePartSchema, {
		status: Status.SUCCESS,
		resultSet: {
			columns: [{ name, type: new Uint64Type().encode() }],
			rows: [{ items: [new Uint64(value).encode()] }],
		},
	})
}

function match(ids: bigint[], inside = true) {
	return create(ExecuteQueryResponsePartSchema, {
		status: Status.SUCCESS,
		resultSet: {
			columns: [
				{ name: 'id', type: new Uint64Type().encode() },
				{ name: 'matchesGroup', type: new BoolType().encode() },
			],
			rows: ids.map((id) => {
				return { items: [new Uint64(id).encode(), new Bool(inside).encode()] }
			}),
		},
	})
}

test('invalid projections, patches and group operations never acquire a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	await expect(docs.get([1n], { fields: ['source', 'source'] })).rejects.toThrow(/unique/)

	// @ts-expect-error A JavaScript caller can send an empty patch.
	await expect(docs.patch(1n, {})).rejects.toThrow(/at least one/)
	// @ts-expect-error The key is immutable.
	await expect(docs.patch(1n, { id: 5n })).rejects.toThrow(/patch field/)

	// @ts-expect-error Deletion requires at least one filter term.
	await expect(docs.deleteWhere({ filter: {}, maxRows: 4 })).rejects.toThrow(/empty/)
	await expect(docs.deleteWhere({ filter: { source: 'docs' }, maxRows: 4097 })).rejects.toThrow(
		/maxRows/
	)

	await expect(docs.replaceWhere({ ...replacement, records: [] })).rejects.toThrow(/deleteWhere/)
	await expect(docs.replaceWhere({ ...replacement, records: [first, first] })).rejects.toThrow(
		/Duplicate/
	)

	await expect(
		docs.replaceWhere({ ...replacement, filter: { source: 'other' } })
	).rejects.toThrow(/not match/)
	// @ts-expect-error Replacement requires a nonempty scope.
	await expect(docs.replaceWhere({ ...replacement, filter: {} })).rejects.toThrow(/non-empty/)
	await expect(
		// @ts-expect-error Comparison operators are only accepted for count and deleteWhere.
		docs.replaceWhere({ ...replacement, filter: { source: { ne: 'docs' } } })
	).rejects.toThrow(/string/i)

	expect(server.createCount).toBe(0)
})

test('range reads reject gaps, non-key conditions and invalid bounds before opening a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, {
		table: 'editions',
		primaryKey: ['tenant', 'document', 'part'],
		fields: {
			tenant: new Utf8Type(),
			document: new Utf8Type(),
			part: new Uint64Type(),
			title: new Utf8Type(),
		},
	})

	let invalid = [
		{},
		{ part: 0n },
		{ tenant: 'east', part: 1n },
		{ tenant: { gte: 'east' }, document: 'guide' },
		{ tenant: 'east', title: 'guide' },
		{ tenant: { in: ['east'] } },
		{ tenant: { ne: 'east' } },
		{ tenant: { lt: 'a', lte: 'b' } },
		{ tenant: {} },
		{ tenant: undefined },
		{ $or: [{ tenant: 'east' }] },
	]

	await Promise.all(
		invalid.map(async (filter) => {
			await expect(
				docs.getRange({ filter: filter as { tenant: string }, limit: 2 })
			).rejects.toThrow(TypeError)
		})
	)

	let filter = { tenant: 'east' }
	await expect(docs.getRange({ filter, limit: 0 })).rejects.toThrow(/limit/)
	await expect(docs.getRange({ filter, limit: 4097 })).rejects.toThrow(/limit/)
	expect(server.createCount).toBe(0)
})

test('a range read rejects a truncated result and retries without keeping earlier rows', async ({
	signal,
}) => {
	let attempt = 0

	using server = await startClientServer({
		async *executeQuery() {
			let result = scalarResult(BigInt(++attempt), 'id')
			result.resultSet!.truncated = attempt === 3
			yield result

			if (attempt === 1) {
				yield statusPart(Status.OVERLOADED)
			}
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)
	let request = { filter: { id: { gt: 0n } }, fields: [], limit: 3 } as const

	expect(await docs.getRange(request, signal)).toEqual([{ id: 2n }])
	await expect(docs.getRange(request, signal)).rejects.toThrow(/truncated/)
})

test('incomplete reads and out-of-scope keys stop the transaction before any write', async ({
	signal,
}) => {
	let truncated = match([1n])
	truncated.resultSet!.truncated = true
	let replies = [truncated, scalarResult(3n), match([1n], false), match([2n, 3n])]

	using server = await startClientServer({
		async *executeQuery() {
			yield replies.shift()!
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	await expect(docs.replaceWhere(replacement, signal)).rejects.toThrow(/Incomplete/)
	await expect(
		docs.deleteWhere({ filter: replacement.filter, maxRows: 2 }, signal)
	).rejects.toThrow(/maxRows/)
	await expect(docs.replaceWhere(replacement, signal)).rejects.toThrow(/another group/)
	await expect(docs.replaceWhere(replacement, signal)).rejects.toThrow(/distinct IDs/)

	expect(server.executions).toHaveLength(4)
	expect(server.rollbacks).toHaveLength(4)
	expect(server.commits).toHaveLength(0)
})

test('bounded deletion refuses missing or truncated counts and rolls back', async ({ signal }) => {
	let truncated = scalarResult(1n)
	truncated.resultSet!.truncated = true
	let responses = [truncated, statusPart(Status.SUCCESS)]

	using server = await startClientServer({
		async *executeQuery() {
			yield responses.shift()!
		},
	})
	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)
	let request = { filter: { source: 'docs' }, maxRows: 1 }

	await expect(docs.deleteWhere(request, signal)).rejects.toThrow(/deletion count/)
	await expect(docs.deleteWhere(request, signal)).rejects.toThrow(/deletion count/)
	expect(server.rollbacks).toHaveLength(2)
	expect(server.commits).toHaveLength(0)
})

test('replacement snapshots the batch and re-reads stale IDs on transaction replay', async ({
	signal,
}) => {
	let attempts = 0
	let input = { ...first }

	using server = await startClientServer({
		async *executeQuery(req) {
			if (
				req.query.value &&
				'text' in req.query.value &&
				req.query.value.text.startsWith('UPSERT')
			) {
				yield statusPart(attempts === 1 ? Status.ABORTED : Status.SUCCESS)
			} else {
				input.body = 'later'
				attempts++
				yield match([1n, BigInt(attempts + 1)])
			}
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	await using docs = new SearchCollection(sql, definition)

	expect(await docs.replaceWhere({ ...replacement, records: [input] }, signal)).toBe(2)
	expect(server.begins).toHaveLength(2)
	expect(server.commits).toHaveLength(1)

	for (let i of [1, 3]) {
		let write = server.executions[i]!
		expect(write.query.value).toMatchObject({
			text: expect.stringMatching(/^UPSERT INTO .*; DELETE FROM /s),
		})

		expect(write.txControl?.txSelector).toEqual(server.executions[i - 1]!.txControl?.txSelector)

		expect(
			write.parameters.$p1!.value!.items.map((item) => {
				return item.value.value
			})
		).toEqual([i === 1 ? 2n : 3n])

		expect(
			write.parameters.$p0!.value!.items[0]!.items.map((item) => {
				return item.value.value
			})
		).toContain('first')
	}
})

test('a retried group delete checks the physical filter type again before writing', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.ABORTED)
		},
	})

	let tables = mockTables(server, undefined, ['id'], new Uint64Type())
	let changedTable = create(DescribeTableResultSchema, {
		primaryKey: ['id'],
		columns: [
			{ name: 'id', type: new Uint64Type().encode() },
			{ name: 'source', type: new Uint64Type().encode() },
		],
	})
	let describe = vi
		.spyOn(tables, 'get')
		.mockReturnValueOnce(undefined)
		.mockReturnValue(changedTable)

	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)
	let request = { filter: { source: 'docs' }, maxRows: 1 }

	await expect(docs.deleteWhere(request, signal)).rejects.toThrow(/source.*Utf8.*UINT64/)
	expect(describe).toHaveBeenCalledTimes(2)
	expect(server.executions).toHaveLength(1)
	expect(server.commits).toHaveLength(0)
})

test('count preserves Uint64 values and rejects truncated results', async ({ signal }) => {
	let n = 2n ** 63n + 7n
	let call = 0

	using server = await startClientServer({
		async *executeQuery() {
			let result = scalarResult(n)
			result.resultSet!.truncated = ++call === 2
			yield result
		},
	})
	mockTables(server, undefined, ['id'], new Uint64Type())

	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	expect(await docs.count({ filter: { source: 'private input' } }, signal)).toBe(n)
	expect(server.executions[0]!.query.value).not.toMatchObject({
		text: expect.stringContaining('private input'),
	})

	await expect(docs.count(signal)).rejects.toThrow(/Invalid count/)
})

test('projection and patch share the caller transaction and do not read unselected columns', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery(request) {
			if (
				request.query.value &&
				'text' in request.query.value &&
				request.query.value.text.startsWith('SELECT')
			) {
				let result = match([1n])
				result.resultSet!.columns.pop()
				result.resultSet!.rows[0]!.items.pop()
				yield result
			} else {
				yield statusPart(Status.SUCCESS)
			}
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	await using docs = new SearchCollection(sql, definition)

	await sql.begin({ signal }, async (tx) => {
		let records = docs.withTransaction(tx)

		await records.patch(1n, { body: 'private text' })
		expect(await records.get([1n], { fields: [] })).toEqual([{ id: 1n }])
	})

	expect(server.executions[0]!.query.value).not.toMatchObject({
		text: expect.stringContaining('private text'),
	})
	expect(server.executions[1]!.query.value).not.toMatchObject({
		text: expect.stringContaining('body'),
	})

	expect(server.commits).toHaveLength(1)
})

test('group writes reject weak isolation before reading keys or changing data', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	await sql.begin({ signal, isolation: 'snapshotReadWrite' }, async (tx) => {
		let records = docs.withTransaction(tx)
		await expect(records.replaceWhere(replacement, signal)).rejects.toThrow(/serializable/)
		await expect(
			records.deleteWhere({ filter: replacement.filter, maxRows: 1 }, signal)
		).rejects.toThrow(/serializable/)
	})

	expect(server.executions).toHaveLength(0)
})
