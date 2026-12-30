import { expect, test } from 'vitest'

import { query } from '@ydbjs/query'
import { OptionalType } from '@ydbjs/value/optional'
import { JsonType, Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { startClientServer } from '../../query/src/client.fixtures.ts'
import { SearchCollection, defineCollection } from './index.ts'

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
		return new SearchCollection(sql, {
			...definition,
			indexes: {
				text: { kind: 'fulltext', field: 'title', prefix: ['tenantId', 'documentId'] },
			},
		})
	}).toThrow(/prefix/)

	expect(server.createCount).toBe(0)
})

test('a top-level id is rejected with or without a primaryKey', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let shorthand = { table: 'docs', id: new Utf8Type(), fields: { title: new Utf8Type() } }
	for (let input of [shorthand, { ...definition, id: new Utf8Type() }]) {
		let config = input as typeof definition

		expect(() => defineCollection(config)).toThrow(TypeError)
		expect(() => new SearchCollection(sql, config)).toThrow(TypeError)
	}

	expect(server.createCount).toBe(0)
})

test('defineCollection snapshots the declaration and accepts id in index prefixes', () => {
	let primaryKey: ['id', 'part'] = ['id', 'part']
	let config = defineCollection({
		table: 'passages',
		primaryKey,
		fields: {
			id: new Utf8Type(),
			part: new Uint64Type(),
			title: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
		indexes: {
			titles: { kind: 'fulltext', field: 'title', prefix: ['id'] },
			nearby: { kind: 'vector', field: 'embedding', prefix: ['id'], similarity: 'cosine' },
		},
	})

	primaryKey.reverse()
	expect(config.primaryKey).toEqual(['id', 'part'])
	expect(config.indexes.titles.prefix).toEqual(['id'])
	expect(config.indexes.nearby.prefix).toEqual(['id'])
	expect(Object.isFrozen(config)).toBe(true)
	expect(Object.isFrozen(config.primaryKey)).toBe(true)
	expect(Object.isFrozen(config.indexes.titles.prefix)).toBe(true)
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

test('keyOf extracts native values from input rows and rejects missing or mistyped parts', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, defineCollection(definition))

	let key = { tenantId: 'west', documentId: 7n }
	expect(docs.keyOf({ ...key, documentId: new Uint64(7n), title: 'Recovery' })).toEqual(key)
	// @ts-expect-error Missing key parts also fail for JavaScript callers.
	expect(() => docs.keyOf({ documentId: 7n })).toThrow(/tenantId/)
	// @ts-expect-error Uint64 requires bigint or an SDK value.
	expect(() => docs.keyOf({ ...key, documentId: 7 })).toThrow(/requires bigint/)
	expect(server.createCount).toBe(0)
})
