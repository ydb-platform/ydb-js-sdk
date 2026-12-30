import { expect, test } from 'vitest'

import { query } from '@ydbjs/query'
import { Int32Type, Int64Type, Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { startClientServer } from '../../query/src/client.fixtures.ts'
import { SearchCollection } from './index.ts'

let definition = {
	table: 'docs',
	primaryKey: ['id'],
	fields: {
		id: new Utf8Type(),
		language: new Utf8Type(),
		title: new Utf8Type(),
		embedding: { vector: Float32Vector, dimensions: 2 },
	},
	indexes: {
		nearby: {
			kind: 'vector',
			name: 'semantic',
			field: 'embedding',
			prefix: ['language'],
			similarity: 'cosine',
		},
		titles: { kind: 'fulltext', field: 'title', prefix: ['language'] },
	},
} as const

test('named searches reject an index override before acquiring a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	let prefix = { language: 'en' }
	let vector = [1, 0]

	await expect(
		// @ts-expect-error The handle already selects the index.
		docs.indexes.nearby.search({ index: 'nearby', prefix, vector, limit: 1 })
	).rejects.toThrow(/index/i)

	await expect(
		// @ts-expect-error A text search cannot be redirected to another index.
		docs.indexes.titles.search({ index: 'nearby', prefix, text: 'backup', limit: 1 })
	).rejects.toThrow(/index/i)

	expect(server.createCount).toBe(0)
})

test('index handles expose the frozen declaration and share the collection lifetime', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let docs = new SearchCollection(sql, definition)
	let { nearby, titles } = docs.indexes

	expect(nearby.definition).toEqual(definition.indexes.nearby)
	expect(titles.definition).toEqual(definition.indexes.titles)
	expect(Object.isFrozen(nearby.definition)).toBe(true)
	expect(Object.isFrozen(nearby.definition.prefix)).toBe(true)
	expect(Object.isFrozen(titles.definition)).toBe(true)

	await docs[Symbol.asyncDispose]()

	await expect(nearby.create()).rejects.toThrow(/disposed/)
	await expect(titles.create()).rejects.toThrow(/disposed/)
	await expect(
		nearby.search({ prefix: { language: 'en' }, vector: [1, 0], limit: 1 })
	).rejects.toThrow(/disposed/)

	expect(server.createCount).toBe(0)
})

test('BM25 rejects nested integer key predicates before opening a session', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let types = [new Int32Type(), new Uint32Type(), new Int64Type(), new Uint64Type()]
	await Promise.all(
		types.map(async (key) => {
			await using docs = new SearchCollection(sql, {
				...definition,
				fields: { ...definition.fields, id: key },
				columns: { id: 'article_number' },
			})

			let value = key instanceof Int64Type || key instanceof Uint64Type ? 3n : 3
			let options = { text: 'backup', limit: 1, prefix: { language: 'en' } }
			let filter = { $and: [{ $or: [{ $not: { id: { gte: value } } }] }] }

			await expect(
				// @ts-expect-error Exercise the runtime check used by JavaScript callers.
				docs.fulltext({ ...options, filter })
			).rejects.toThrow(/id.*KIKIMR-28605/)

			await expect(
				// @ts-expect-error Named indexes must enforce the same rule.
				docs.indexes.titles.search({ ...options, filter: { id: value } })
			).rejects.toThrow(/KIKIMR-28605/)
		})
	)

	expect(server.createCount).toBe(0)
})

test('hybrid rejects nested IN on the leading key before executing', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)

	let request = { text: 'backup', vector: [1, 0], prefix: { language: 'en' }, limit: 2 }
	let candidateFilter = { $not: { $or: [{ id: { in: ['a', 'b'] } }] } }

	await expect(
		// @ts-expect-error Hybrid cannot bind a list to the first primary key column.
		docs.hybrid({ ...request, candidateFilter })
	).rejects.toThrow(/first primary key column "id"/)

	expect(server.createCount).toBe(0)
})
