import { test as base, expect } from 'vitest'

import { SearchCollection } from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import { Json, JsonType, Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector, Int8Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

test('the mapped key type is checked before point, group and range operations', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['sku'],
		columns: { sku: 'product_id' },
		fields: { sku: new Uint32Type(), title: new Utf8Type() },
	})

	await sql`CREATE TABLE ${rows.table} (
		product_id Uint64 NOT NULL, title Utf8 NOT NULL, PRIMARY KEY (product_id)
	)`.signal(signal)
	await sql`UPSERT INTO ${rows.table} (product_id, title) VALUES (7ul, 'original')`.signal(signal)

	let mismatch = /product_id.*Uint32/
	await expect(rows.patch(7, { title: 'changed' }, signal)).rejects.toThrow(mismatch)
	await expect(rows.delete([7], signal)).rejects.toThrow(mismatch)
	await expect(rows.upsert([{ sku: 7, title: 'changed' }], signal)).rejects.toThrow(mismatch)
	await expect(rows.get([7], signal)).rejects.toThrow(mismatch)
	await expect(rows.getRange({ filter: { sku: { gte: 1 } }, limit: 3 }, signal)).rejects.toThrow(
		mismatch
	)
	await expect(
		rows.deleteWhere({ filter: { title: 'original' }, maxRows: 1 }, signal)
	).rejects.toThrow(mismatch)

	let [stored] = await sql`SELECT product_id, title FROM ${rows.table}`.signal(signal)
	expect(stored).toEqual([{ product_id: 7n, title: 'original' }])
})

test('reads check projected types and reject SQL NULL in a required column', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: {
			id: new Utf8Type(),
			title: new Utf8Type(),
			cost: new Uint32Type(),
			metadata: new JsonType(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await sql`CREATE TABLE ${rows.table} (
		id Utf8, title Utf8, cost Uint64, metadata Json, embedding String, PRIMARY KEY (id)
	)`.signal(signal)
	await sql`UPSERT INTO ${rows.table} (id, title, cost, metadata, embedding) VALUES
		('present', 'guide', 42ul, CAST('null' AS Json), ${new Float32Vector([1, 0])}),
		('missing', NULL, 18ul, NULL, ${new Float32Vector([0, 1])})`.signal(signal)

	expect(await rows.get(['present'], { fields: ['title', 'metadata'] }, signal)).toEqual([
		{ id: 'present', title: 'guide', metadata: null },
	])
	await expect(rows.get(['present'], { fields: ['cost'] }, signal)).rejects.toThrow(
		/cost.*Uint32/
	)
	await expect(
		rows.knn(
			{
				field: 'embedding',
				vector: [1, 0],
				similarity: 'cosine',
				fields: ['cost'],
				limit: 2,
			},
			signal
		)
	).rejects.toThrow(/cost.*Uint32/)
	await expect(rows.get(['missing'], { fields: ['title'] }, signal)).rejects.toThrow(
		/title.*NULL/
	)
	await expect(rows.get(['missing'], { fields: ['metadata'] }, signal)).rejects.toThrow(
		/metadata.*NULL/
	)
})

test('copying required JSON into a nullable column preserves a present JSON null', async ({
	db: { sql, table },
	signal,
}) => {
	let definition = {
		primaryKey: ['id'],
		fields: {
			id: new Utf8Type(),
			metadata: new OptionalType(new JsonType()),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	} as const

	await using source = new SearchCollection(sql, { table, ...definition })
	await using target = new SearchCollection(sql, { table: table + '_copy', ...definition })

	await sql`CREATE TABLE ${source.table} (
		id Utf8 NOT NULL, metadata Json NOT NULL, embedding String NOT NULL, PRIMARY KEY (id)
	)`.signal(signal)
	await sql`UPSERT INTO ${source.table} (id, metadata, embedding)
		VALUES ('one', ${new Json('null')}, ${new Float32Vector([1, 0])})`.signal(signal)

	let records = await source.get(['one'], signal)
	let range = await source.getRange({ filter: { id: 'one' }, limit: 1 }, signal)
	let hits = await source.knn(
		{ field: 'embedding', vector: [1, 0], similarity: 'cosine', limit: 1 },
		signal
	)

	expect.soft(records[0]?.metadata).toEqual(new Json('null'))
	expect.soft(range[0]?.metadata).toEqual(new Json('null'))
	expect.soft(hits[0]?.fields.metadata).toEqual(new Json('null'))

	try {
		await target.create(signal)
		await target.upsert(records, signal)

		let [copied] =
			await sql`SELECT id, metadata IS NULL AS missing FROM ${target.table}`.signal(signal)
		expect(copied).toEqual([{ id: 'one', missing: false }])
	} finally {
		await sql`DROP TABLE IF EXISTS ${target.table}`.signal(AbortSignal.timeout(10_000))
	}
})

test('search and patch validate only the vectors they use', async ({
	db: { sql, table },
	signal,
}) => {
	let embedding = { dimensions: 2, vector: Float32Vector, model: 'text-v1' }
	let schema = {
		table,
		primaryKey: ['id'],
		columns: { body: 'body-vector' },
		fields: { id: new Utf8Type(), title: new Utf8Type(), body: embedding, image: embedding },
		indexes: {
			semantic: { kind: 'vector', field: 'body', similarity: 'cosine' },
			lexical: { kind: 'fulltext', field: 'title' },
		},
	} as const

	await using original = new SearchCollection(sql, schema)
	await original.create(signal)
	await original.upsert([{ id: 'one', title: 'backup', body: [1, 0], image: [0, 1] }], signal)

	await using reader = new SearchCollection(sql, {
		...schema,
		fields: { ...schema.fields, body: { ...embedding, model: 'text-v2' } },
	})

	let request = { vector: [1, 0], limit: 1, fields: ['title'] } as const
	let mismatch = /model mismatch.*body-vector/i

	await expect(
		reader.knn({ ...request, field: 'body', similarity: 'cosine' }, signal)
	).rejects.toThrow(mismatch)
	await expect(reader.indexes.semantic.search(request, signal)).rejects.toThrow(mismatch)
	await expect(reader.hybrid({ ...request, text: 'backup' }, signal)).rejects.toThrow(mismatch)
	await expect(reader.get(['one'], signal)).rejects.toThrow(mismatch)

	await reader.patch('one', { image: [1, 0] }, signal)
	let image = { ...request, field: 'image', similarity: 'cosine' } as const
	expect(await reader.knn(image, signal)).toMatchObject([
		{ key: 'one', score: 1, fields: { title: 'backup' } },
	])
	await expect(reader.knn({ ...image, fields: ['body'] }, signal)).rejects.toThrow(mismatch)

	let mismatches = [
		{ ...embedding, vector: Int8Vector },
		{ ...embedding, dimensions: 3 },
	]
	await Promise.all(
		mismatches.map(async (body) => {
			await using other = new SearchCollection(sql, {
				...schema,
				fields: { ...schema.fields, body },
			})
			let vector = Array(body.dimensions).fill(1)
			await expect(
				other.knn({ field: 'body', distance: 'euclidean', limit: 1, vector }, signal)
			).rejects.toThrow(/dimensional/)
		})
	)
})

test('a vector index confirms a previously unknown external layout on the same collection', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Uint64Type(), v: { vector: Float32Vector, dimensions: 2 } },
		indexes: {
			nearby: { kind: 'vector', field: 'v', similarity: 'cosine', levels: 1, clusters: 2 },
		},
	})

	await sql`CREATE TABLE ${rows.table} (
		id Uint64 NOT NULL, v String NOT NULL, PRIMARY KEY (id)
	)`.signal(signal)
	expect(await rows.validateVectors(signal)).toBe(false)
	await rows.upsert(
		[
			{ id: 1n, v: [1, 0] },
			{ id: 2n, v: [0, 1] },
		],
		signal
	)
	await rows.indexes.nearby.create(signal)
	expect(await rows.validateVectors(signal)).toBe(true)
})
