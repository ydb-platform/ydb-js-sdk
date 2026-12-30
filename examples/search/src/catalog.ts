import assert from 'node:assert/strict'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Uint32Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { temporaryTable } from './temporary-table.js'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)
await using table = temporaryTable(sql, 'catalog')

let signal = AbortSignal.timeout(120_000)

await using products = new SearchCollection(sql, {
	table: table.name,
	primaryKey: ['id'],

	fields: {
		id: new Utf8Type(),
		name: new Utf8Type(),
		category: new Utf8Type(),
		price: new Uint32Type(),
		embedding: { vector: Float32Vector, dimensions: 3 },
	},

	indexes: {
		embeddingByCategory: {
			kind: 'vector',
			field: 'embedding',
			prefix: ['category'],
			similarity: 'cosine',
			levels: 1,
			clusters: 2,
		},
	},
})

await products.create(signal)

await products.upsert(
	[
		{ id: 'm1', name: 'Studio', category: 'headphones', price: 180, embedding: [2, 0, 0] },
		{ id: 'm2', name: 'Travel', category: 'headphones', price: 140, embedding: [4, 1, 0] },
		{ id: 's1', name: 'Bookshelf', category: 'speakers', price: 100, embedding: [0, 1, 0] },
		{ id: 's2', name: 'Soundbar', category: 'speakers', price: 220, embedding: [0, 4, 1] },
	],
	signal
)

let nextModel = {
	id: 'm3',
	name: 'Studio Pro',
	category: 'headphones',
	price: 240,
	embedding: new Float32Array([0.95, 0, 0.05]),
}

await sql.begin({ signal }, async (tx) => {
	let records = products.withTransaction(tx)

	await records.patch('m1', { price: 120 })
	await records.upsert([nextModel])
})

let [discounted] = await products.get(['m1'], { fields: ['price'] }, signal)
assert.equal(discounted?.price, 120)

let vector = [1, 0, 0]
let filter = {
	category: 'headphones',
	$or: [{ price: { lte: 125 } }, { name: 'Studio Pro' }],
}

let exact = await products.knn(
	{
		field: 'embedding',
		vector,
		similarity: 'cosine',
		filter,
		fields: ['name', 'price'],
		limit: 5,
	},
	signal
)

assert.equal(exact.length, 2)
assert.equal(exact[0]?.key, 'm1')
assert.equal(exact[1]?.key, 'm3')

console.log('Exact matches', exact)

let { embeddingByCategory } = products.indexes

await embeddingByCategory.create(signal)
await products.validate(signal)

let actual = await products.describe(signal)

assert(
	actual.indexes.some((index) => {
		return index.name === 'embeddingByCategory' && index.status === 'ready'
	})
)

let candidates = await embeddingByCategory.search(
	{
		vector,
		prefix: { category: 'headphones' },
		searchTopSize: 2,
		fields: [],
		limit: 2,
	},
	signal
)

assert(candidates.length > 0)

let ids = candidates.map((hit) => hit.key)

console.log('ANN candidates', ids)

// Cosine ignores vector length. Euclidean distance can change the order.
let reranked = await products.knn(
	{
		field: 'embedding',
		vector,
		distance: 'euclidean',
		filter: { id: { in: ids } },
		fields: ['name', 'category', 'price'],
		limit: ids.length,
	},
	signal
)

assert.deepEqual(new Set(reranked.map((hit) => hit.key)), new Set(ids))

if (ids.includes('m1') && ids.includes('m3')) {
	assert.equal(reranked[0]?.key, 'm3')
}

for (let hit of reranked) {
	assert.equal(hit.fields.category, 'headphones')
}

console.log('Reranked headphones', reranked)

let speakers = { category: 'speakers' }
let previous = await products.replaceWhere(
	{
		filter: speakers,
		records: [
			{
				id: 's1',
				name: 'Bookshelf',
				category: 'speakers',
				price: 100,
				embedding: [0, 1, 0],
			},
		],
		maxRows: 10,
	},
	signal
)

assert.equal(previous, 2)

await products.patch('s1', { price: 90 }, signal)
assert.equal(await products.count({ filter: speakers }, signal), 1n)

assert.equal(await products.deleteWhere({ filter: speakers, maxRows: 1 }, signal), 1)
