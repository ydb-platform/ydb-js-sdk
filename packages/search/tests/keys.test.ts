import { test as base, expect } from 'vitest'

import type { SQLClient } from '@ydbjs/query'
import { SearchCollection, defineCollection } from '@ydbjs/search'
import { Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

function openByDocumentId(sql: SQLClient, table: string) {
	return new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		columns: { id: 'documentId' },
		fields: { id: new Utf8Type(), tenantId: new Utf8Type(), title: new Utf8Type() },
	})
}

async function createTenantTable(sql: SQLClient, table: string, signal: AbortSignal) {
	let path = sql.identifier(table)
	await sql`CREATE TABLE ${path} (
		tenantId Utf8 NOT NULL,
		documentId Utf8 NOT NULL,
		title Utf8 NOT NULL,
		PRIMARY KEY (tenantId, documentId)
	)`.signal(signal)

	await sql`UPSERT INTO ${path} (tenantId, documentId, title)
		VALUES ('A', '42', 'first'), ('B', '42', 'second')`.signal(signal)
}

async function expectBothTenants(sql: SQLClient, table: string, signal: AbortSignal) {
	let [rows] = await sql`
		SELECT tenantId, title FROM ${sql.identifier(table)} ORDER BY tenantId
	`.signal(signal)

	expect(rows).toEqual([
		{ tenantId: 'A', title: 'first' },
		{ tenantId: 'B', title: 'second' },
	])
}

test('point operations reject a partial key on an external table without prior validation', async ({
	db: { sql, table },
	signal,
}) => {
	await createTenantTable(sql, table, signal)
	await using docs = openByDocumentId(sql, table)

	await expect.soft(docs.get(['42'], signal)).rejects.toThrow(/primary key/i)
	await expect
		.soft(docs.patch('42', { title: 'changed' }, signal))
		.rejects.toThrow(/primary key/i)
	await expect.soft(docs.delete(['42'], signal)).rejects.toThrow(/primary key/i)

	await expectBothTenants(sql, table, signal)
})

test('point writes cannot use a cached partial key after an external table replacement', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = openByDocumentId(sql, table)
	await docs.create(signal)
	await docs.validate(signal)

	await sql`DROP TABLE ${docs.table}`.signal(signal)
	await createTenantTable(sql, table, signal)

	await expect.soft(docs.patch('42', { title: 'changed' }, signal)).rejects.toThrow()
	await expect.soft(docs.delete(['42'], signal)).rejects.toThrow()
	await expectBothTenants(sql, table, signal)

	await expect(docs.validate(signal)).rejects.toThrow(/primary key/i)
	await expect(docs.get(['42'], signal)).rejects.toThrow(/primary key/i)
})

test('MMR rejects a partial key before a lookup can cross tenant boundaries', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: {
			id: new Utf8Type(),
			tenantId: new Utf8Type(),
			title: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await sql`CREATE TABLE ${docs.table} (
		tenantId Utf8 NOT NULL,
		id Utf8 NOT NULL,
		title Utf8 NOT NULL,
		embedding String NOT NULL,
		PRIMARY KEY (tenantId, id)
	)`.signal(signal)

	let vector = new Float32Vector([1, 0])
	await sql`UPSERT INTO ${docs.table} (tenantId, id, title, embedding)
		VALUES ('A', '42', 'public', ${vector}), ('B', '42', 'private', ${vector})`.signal(signal)

	await expect(
		docs.knn(
			{
				field: 'embedding',
				vector,
				similarity: 'cosine',
				filter: { tenantId: 'A' },
				fields: ['title'],
				mmr: { fetchK: 1, lambda: 0.5 },
				limit: 1,
			},
			signal
		)
	).rejects.toThrow(/primary key/i)
})

let documents = {
	fields: {
		documentId: new Uint64Type(),
		title: new Utf8Type(),
		tenantId: new Utf8Type(),
	},
	primaryKey: ['tenantId', 'documentId'],
	columns: { tenantId: 'owner', documentId: 'doc_number' },
} as const

test('composite lookups preserve key order and pair each tenant with its own document', async ({
	db: { sql, table },
	signal,
}) => {
	let definition = defineCollection({ table, ...documents })
	await using docs = new SearchCollection(sql, definition)
	await docs.create(signal)
	await docs.validate(signal)

	expect((await docs.describe(signal)).primaryKey).toEqual(['owner', 'doc_number'])

	let documentId = 2n ** 63n + 1n
	let a = { tenantId: 'A', documentId }
	let b = { tenantId: 'B', documentId }
	let c = { tenantId: 'A', documentId: 7n }
	let d = { tenantId: 'B', documentId: 7n }

	await docs.upsert(
		[
			{ ...a, title: 'alpha' },
			{ ...b, title: 'beta' },
			{ ...c, title: 'gamma' },
			{ ...d, title: 'delta' },
		],
		signal
	)

	let duplicate = { documentId: new Uint64(documentId), tenantId: 'B' }
	let missing = { tenantId: 'C', documentId }
	let keys = [b, missing, c, duplicate, a]

	expect(await docs.get(keys, { fields: [] }, signal)).toEqual([b, c, a])

	let summaries = await docs.get(keys, { fields: ['title'] }, signal)
	expect(summaries.map(docs.keyOf)).toEqual([b, c, a])

	// A fresh handle must check the key through the transaction's only session.
	await using reopened = new SearchCollection(sql, definition)
	await sql.begin({ signal }, async (tx) => {
		let records = reopened.withTransaction(tx)

		await records.patch(b, { title: 'updated' })
		expect(await records.get([a, b])).toEqual([
			{ ...a, title: 'alpha' },
			{ ...b, title: 'updated' },
		])

		await records.delete([a, d])
		expect(await records.get([d, b, c, a])).toEqual([
			{ ...b, title: 'updated' },
			{ ...c, title: 'gamma' },
		])
	})

	let [rows] = await sql`
		SELECT owner AS tenantId, doc_number AS documentId, title
		FROM ${docs.table} ORDER BY owner
	`.signal(signal)

	expect(rows).toEqual([
		{ ...c, title: 'gamma' },
		{ ...b, title: 'updated' },
	])
})

test('validation rejects a reversed primary key even when column names and types match', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, { table, ...documents })
	await docs.create(signal)

	await using reversed = new SearchCollection(sql, {
		table,
		...documents,
		primaryKey: ['documentId', 'tenantId'],
	})

	await expect(reversed.validate(signal)).rejects.toThrow(/primary key/i)
})

test('group writes count full keys and preserve matching document numbers in other tenants', async ({
	db: { sql, table },
	signal,
}) => {
	await using docs = new SearchCollection(sql, { table, ...documents })
	await docs.create(signal)

	let a = { tenantId: 'A', documentId: 1n }
	let b = { tenantId: 'B', documentId: 1n }
	let c = { tenantId: 'A', documentId: 2n }
	let d = { tenantId: 'B', documentId: 2n }

	await docs.upsert(
		[
			{ ...a, title: 'old' },
			{ ...b, title: 'private' },
			{ ...c, title: 'obsolete' },
			{ ...d, title: 'private' },
		],
		signal
	)

	let filter = { tenantId: 'A' }
	let records = [{ ...a, title: 'new' }]

	expect(await docs.replaceWhere({ filter, records, maxRows: 2 }, signal)).toBe(2)
	expect(await docs.get([a, b, c, d], signal)).toEqual([
		...records,
		{ ...b, title: 'private' },
		{ ...d, title: 'private' },
	])

	let shared = { documentId: 1n }
	await expect(docs.deleteWhere({ filter: shared, maxRows: 1 }, signal)).rejects.toThrow(
		/maxRows/
	)
	expect(await docs.deleteWhere({ filter: shared, maxRows: 2 }, signal)).toBe(2)
	expect(await docs.get([a, b, c, d], signal)).toEqual([{ ...d, title: 'private' }])
})

test('a single named primary key accepts scalar IDs and returns flat rows', async ({
	db: { sql, table },
	signal,
}) => {
	await using products = new SearchCollection(sql, {
		table,
		fields: {
			title: new Utf8Type(),
			sku: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
		primaryKey: ['sku'],
	})

	await products.create(signal)
	await products.upsert([{ sku: 'A', title: 'original', embedding: [1, 0] }], signal)
	await products.patch('A', { title: 'new' }, signal)

	let hits = await products.knn(
		{ field: 'embedding', vector: [1, 0], similarity: 'cosine', fields: ['title'], limit: 1 },
		signal
	)
	expect(hits[0]?.key).toBe('A')
	expect(hits[0]?.fields).toEqual({ title: 'new' })

	let productsByKey = await products.get(
		hits.map((hit) => hit.key),
		{ fields: ['title'] },
		signal
	)
	expect(productsByKey).toEqual([{ sku: 'A', title: 'new' }])
	expect(productsByKey.map(products.keyOf)).toEqual(['A'])

	await products.delete(productsByKey.map(products.keyOf), signal)
	expect(await products.count(signal)).toBe(0n)
})
