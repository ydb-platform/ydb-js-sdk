import { expect, test } from 'vitest'

import { query } from '@ydbjs/query'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { startClientServer } from '../../query/src/client.fixtures.ts'
import { SearchCollection } from './index.ts'

let definition = {
	table: 'docs',
	id: new Utf8Type(),
	fields: {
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
