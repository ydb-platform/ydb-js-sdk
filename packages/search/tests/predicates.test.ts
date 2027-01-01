import { test as base, expect, vi } from 'vitest'

import { DocumentStore, SearchCollection } from '@ydbjs/search'
import { DoubleType, JsonType, Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

let schema = {
	primaryKey: ['id'],
	columns: { tenant: 'tenant_id' },
	fields: {
		id: new Utf8Type(),
		tenant: new Uint64Type(),
		title: new Utf8Type(),
		embedding: { vector: Float32Vector, dimensions: 2 },
	},
} as const

test('nested filters check physical types even when the field is omitted from the result', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, { table, ...schema })
	await rows.create(signal)

	// These distinct Uint64 values round to the same Double.
	let tenant = 2n ** 53n
	let doc = { title: 'backup', embedding: [1, 0] }
	await rows.upsert(
		[
			{ ...doc, id: 'one', tenant },
			{ ...doc, id: 'two', tenant: tenant + 1n },
		],
		signal
	)

	await using stale = new SearchCollection(sql, {
		table,
		...schema,
		fields: { ...schema.fields, tenant: new DoubleType() },
	})

	let query = {
		field: 'embedding',
		similarity: 'cosine',
		vector: [1, 0],
		fields: [],
		limit: 2,
	} as const
	let hits = await stale.knn({ ...query, filter: { title: 'backup' } }, signal)
	expect(hits).toHaveLength(2)

	let filter = { $and: [{ $or: [{ $not: { tenant: { ne: Number(tenant) } } }] }] }
	let mismatch = /tenant_id.*Double/

	await expect.soft(stale.count({ filter }, signal)).rejects.toThrow(mismatch)
	await expect.soft(stale.knn({ ...query, filter }, signal)).rejects.toThrow(mismatch)
	await expect.soft(stale.deleteWhere({ filter, maxRows: 2 }, signal)).rejects.toThrow(mismatch)
	await expect.soft(stale.deletePage({ filter, limit: 2 }, signal)).rejects.toThrow(mismatch)

	let [stored] = await sql`SELECT id, tenant_id FROM ${rows.table} ORDER BY id`.signal(signal)
	expect(stored).toEqual([
		{ id: 'one', tenant_id: tenant },
		{ id: 'two', tenant_id: tenant + 1n },
	])

	expect(await rows.deleteWhere({ filter: { tenant }, maxRows: 2 }, signal)).toBe(1)
	let [remaining] = await sql`SELECT id FROM ${rows.table}`.signal(signal)
	expect(remaining).toEqual([{ id: 'two' }])
})

test('index prefixes and replacement groups check the mapped column type', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, { table, ...schema })
	await rows.create(signal)

	await using stale = new SearchCollection(sql, {
		table,
		...schema,
		fields: { ...schema.fields, tenant: new Uint32Type() },
		indexes: {
			titles: { kind: 'fulltext', field: 'title', prefix: ['tenant'] },
			nearby: {
				kind: 'vector',
				field: 'embedding',
				similarity: 'cosine',
				prefix: ['tenant'],
			},
		},
	})

	let request = { prefix: { tenant: 1 }, limit: 1 }
	let text = 'backup'
	let vector = [1, 0]
	let mismatch = /tenant_id.*Uint32/

	await expect.soft(stale.indexes.nearby.create(signal)).rejects.toThrow(mismatch)
	await expect.soft(stale.indexes.titles.create(signal)).rejects.toThrow(mismatch)
	await expect
		.soft(stale.indexes.nearby.search({ ...request, vector }, signal))
		.rejects.toThrow(mismatch)
	await expect
		.soft(stale.indexes.titles.search({ ...request, text }, signal))
		.rejects.toThrow(mismatch)
	await expect.soft(stale.hybrid({ ...request, text, vector }, signal)).rejects.toThrow(mismatch)

	let records = [{ id: 'one', tenant: 1, title: text, embedding: vector }]
	await expect.soft(stale.upsert(records, signal)).rejects.toThrow(mismatch)
	await expect.soft(stale.patch('one', request.prefix, signal)).rejects.toThrow(mismatch)

	await expect
		.soft(stale.replaceWhere({ filter: request.prefix, records, maxRows: 1 }, signal))
		.rejects.toThrow(mismatch)

	let [stored] = await sql`SELECT id FROM ${rows.table}`.signal(signal)
	expect(stored).toEqual([])
})

test('document mutations reject a table with only the expected key in common', async ({
	db: { sql, table },
	signal,
}) => {
	let path = sql.identifier(table)
	await sql`CREATE TABLE ${path} (
		documentId Utf8 NOT NULL, chunkIndex Uint32 NOT NULL, payload Utf8 NOT NULL,
		PRIMARY KEY (documentId, chunkIndex)
	)`.signal(signal)
	await sql`UPSERT INTO ${path} (documentId, chunkIndex, payload)
		VALUES ('guide', 0u, 'first'), ('guide', 1u, 'second')`.signal(signal)

	await using store = new DocumentStore(sql, { table })
	await expect.soft(store.add({ id: 'guide', text: 'new' }, signal)).rejects.toThrow(/version/)
	await expect.soft(store.delete('guide', signal)).rejects.toThrow(/version/)

	let [stored] = await sql`SELECT payload FROM ${path} ORDER BY chunkIndex`.signal(signal)
	expect(stored).toEqual([{ payload: 'first' }, { payload: 'second' }])
})

test('document mutations check passage types before embedding or deleting', async ({
	db: { sql, table },
	signal,
}) => {
	let model = { dimensions: 2, model: 'test' }
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['documentId', 'chunkIndex'],
		fields: {
			documentId: new Utf8Type(),
			chunkIndex: new Uint32Type(),
			chunkCount: new Uint32Type(),
			version: new Utf8Type(),
			text: new Uint32Type(),
			metadata: new JsonType(),
			embedding: { vector: Float32Vector, ...model },
		},
	})
	await rows.create(signal)
	await rows.upsert(
		[
			{
				documentId: 'guide',
				chunkIndex: 0,
				chunkCount: 1,
				version: 'v1',
				text: 42,
				metadata: {},
				embedding: [1, 0],
			},
		],
		signal
	)

	let embed = vi.fn(async () => [[1, 0]])
	await using store = new DocumentStore(sql, { table, embedding: { ...model, embed } })
	let mismatch = /text.*Utf8/
	await expect.soft(store.add({ id: 'guide', text: 'new' }, signal)).rejects.toThrow(mismatch)
	expect.soft(embed).not.toHaveBeenCalled()
	await expect.soft(store.delete('guide', signal)).rejects.toThrow(mismatch)

	let [stored] = await sql`SELECT text FROM ${rows.table}`.signal(signal)
	expect(stored).toEqual([{ text: 42 }])
})
