import { test as base, expect } from 'vitest'

import type { SQLClient } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

function openByDocumentId(sql: SQLClient, table: string) {
	return new SearchCollection(sql, {
		table,
		id: new Utf8Type(),
		columns: { id: 'documentId' },
		fields: { tenantId: new Utf8Type(), title: new Utf8Type() },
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
		id: new Utf8Type(),
		fields: {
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
