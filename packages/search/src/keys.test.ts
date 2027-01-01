import { expect, test } from 'vitest'

import { query } from '@ydbjs/query'
import { OptionalType } from '@ydbjs/value/optional'
import { JsonType, Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { startClientServer } from '../../query/src/client.fixtures.ts'
import { SearchCollection } from './index.ts'

let definition = {
	table: 'documents',
	fields: {
		tenantId: new Utf8Type(),
		documentId: new Uint64Type(),
		title: new Utf8Type(),
	},
	primaryKey: ['tenantId', 'documentId'],
} as const

test('primary keys require a nonempty ordered list of distinct required scalar fields', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let fields = {
		...definition.fields,
		author: new OptionalType(new Utf8Type()),
		metadata: new JsonType(),
		embedding: { vector: Float32Vector, dimensions: 2 },
	}

	let invalid: unknown[] = [
		[],
		'tenantId',
		['tenantId', 'tenantId'],
		['tenantId', 'missing'],
		['author'],
		['metadata'],
		['embedding'],
	]

	for (let primaryKey of invalid) {
		expect(() => {
			let config = { ...definition, fields, primaryKey }
			return new SearchCollection(sql, config as typeof definition)
		}).toThrow(TypeError)
	}

	expect(() => {
		let both = { ...definition, id: new Utf8Type() }
		return new SearchCollection(sql, both as typeof definition)
	}).toThrow(TypeError)

	expect(() => {
		return new SearchCollection(sql, {
			...definition,
			indexes: {
				text: { kind: 'fulltext', field: 'title', prefix: ['tenantId', 'documentId'] },
			},
		})
	}).toThrow(/prefix/)

	expect(server.createCount).toBe(0)
})

test('incomplete or ambiguous keys fail before any batch member reaches YDB', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	let key = { tenantId: 'A', documentId: 42n }

	let invalid = [
		{ documentId: 42n },
		{ tenantId: 'A' },
		{ tenantId: 'A', documentId: '42' },
		{ ...key, tenantId: '\ud800' },
		{ ...key, title: 'extra' },
		42n,
	]

	await Promise.all(
		invalid.map(async (value) => {
			let input = value as typeof key

			await expect(docs.get([key, input])).rejects.toThrow(TypeError)
			await expect(docs.patch(input, { title: 'changed' })).rejects.toThrow(TypeError)
			await expect(docs.delete([key, input])).rejects.toThrow(TypeError)
		})
	)

	let changes = { title: 'changed', tenantId: 'B' }
	await expect(docs.patch(key, changes as { title: string })).rejects.toThrow(TypeError)

	let row = { ...key, title: 'first' }
	let duplicate = { title: 'second', documentId: new Uint64(42n), tenantId: 'A' }
	await expect(docs.upsert([row, duplicate])).rejects.toThrow(/duplicate/i)

	expect(server.createCount).toBe(0)
})

test('batch identity preserves string boundaries and declared key order', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let primaryKey: ['tenantId', 'path'] = ['tenantId', 'path']
	await using docs = new SearchCollection(sql, {
		table: 'paths',
		fields: { tenantId: new Utf8Type(), path: new Utf8Type(), title: new Utf8Type() },
		primaryKey,
	})

	primaryKey.reverse()
	expect(docs.definition.primaryKey).toEqual(['tenantId', 'path'])

	let rows = [
		{ tenantId: 'a', path: 'b:c', title: 'first' },
		{ tenantId: 'a:b', path: 'c', title: 'second' },
	]
	expect(() => docs.prepareUpsert(rows)).not.toThrow()
	expect(server.createCount).toBe(0)
})
