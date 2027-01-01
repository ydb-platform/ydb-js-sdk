import { test as base, expect } from 'vitest'

import { SearchCollection } from '@ydbjs/search'
import { Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

let passages = {
	primaryKey: ['documentId', 'chunkIndex'],
	fields: {
		chunkIndex: new Uint32Type(),
		documentId: new Utf8Type(),
		body: new Utf8Type(),
	},
	columns: { documentId: 'doc-id', chunkIndex: 'position', body: 'content' },
} as const

test('range reads order mapped keys before applying the limit and keep keys in projections', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, { table, ...passages })
	await rows.create(signal)

	let documentId = "reader's guide"
	let chunks = [0, 1, 2, 10, 11].map((chunkIndex) => ({
		documentId,
		chunkIndex,
		body: 'part ' + chunkIndex,
	}))

	await rows.upsert(
		[
			...chunks.toReversed(),
			{ documentId: documentId + '#1', chunkIndex: 2, body: 'another document' },
		],
		signal
	)

	let filter = { chunkIndex: { gte: 1, lt: 11 }, documentId }
	expect(await rows.getRange({ filter, fields: ['body'], limit: 3 }, signal)).toEqual(
		chunks.slice(1, 4)
	)
	expect(await rows.getRange({ filter, fields: [], limit: 2 }, signal)).toEqual([
		{ documentId, chunkIndex: 1 },
		{ documentId, chunkIndex: 2 },
	])

	expect(await rows.getRange({ filter: { documentId }, limit: 10 }, signal)).toEqual(chunks)
})

test('catching a range delete budget error inside a transaction cannot commit a partial deletion', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, { table, ...passages })
	await rows.create(signal)
	await rows.upsert(
		[
			{ documentId: 'A', chunkIndex: 0, body: 'first' },
			{ documentId: 'A', chunkIndex: 1, body: 'second' },
			{ documentId: 'A', chunkIndex: 2, body: 'third' },
			{ documentId: 'B', chunkIndex: 1, body: 'other' },
		],
		signal
	)

	let filter = { documentId: 'A', chunkIndex: { gte: 1, lt: 3 } }
	await using reopened = new SearchCollection(sql, { table, ...passages })

	await sql.begin({ signal }, async (tx) => {
		let records = reopened.withTransaction(tx)
		let seen = await records.getRange({ filter, limit: 2 })
		expect(seen.map((row) => row.body)).toEqual(['second', 'third'])

		await expect(records.deleteWhere({ filter, maxRows: 1 })).rejects.toThrow(/maxRows/)
		await records.patch({ documentId: 'A', chunkIndex: 0 }, { body: 'edited' })
	})

	let [bodies] = await sql<[{ content: string }]>`
		SELECT content FROM ${rows.table} ORDER BY \`doc-id\`, \`position\`
	`.signal(signal)

	expect(bodies.map((row) => row.content)).toEqual(['edited', 'second', 'third', 'other'])
	expect(await rows.deleteWhere({ filter, maxRows: 2 }, signal)).toBe(2)
	expect(await rows.getRange({ filter, limit: 2 }, signal)).toEqual([])
	expect(await rows.getRange({ filter: { documentId: 'B' }, limit: 2 }, signal)).toEqual([
		{ documentId: 'B', chunkIndex: 1, body: 'other' },
	])
})

test('single-column ranges preserve Uint64 bounds and include vectors by default', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Uint64Type(), embedding: { vector: Float32Vector, dimensions: 2 } },
	})

	await rows.create(signal)
	let start = 2n ** 63n
	await rows.upsert(
		[
			{ id: start, embedding: [1, 0] },
			{ id: start + 1n, embedding: [0, 1] },
			{ id: start + 2n, embedding: [1, 1] },
		],
		signal
	)

	let filter = { id: { gt: start, lte: start + 1n } }
	expect(await rows.getRange({ filter, limit: 2 }, signal)).toEqual([
		{ id: start + 1n, embedding: new Float32Array([0, 1]) },
	])
})
