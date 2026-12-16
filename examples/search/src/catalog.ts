import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { QueryClient, identifier } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Uint32, Uint32Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using client = new QueryClient(driver)
let table = `catalog_${randomUUID().replaceAll('-', '')}`
let signal = AbortSignal.timeout(120_000)

await using products = new SearchCollection(client, {
	table,
	id: new Utf8Type(),
	fields: {
		name: new Utf8Type(),
		category: new Utf8Type(),
		price: new Uint32Type(),
		embedding: { vector: Float32Vector, dimensions: 3 },
	},
	indexes: {
		byCategory: {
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

try {
	await products.upsert(
		[
			{ id: 'm1', name: 'Studio', category: 'headphones', price: 180, embedding: [1, 0, 0] },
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

	await client.retryTransaction({ signal }, async (tx) => {
		await tx.execute(`UPDATE ${identifier(table)} SET price = $price WHERE id = $id`, {
			id: 'm1',
			price: new Uint32(120),
		})
		await products.withTransaction(tx).upsert([nextModel])
	})

	let [discounted] = await products.get(['m1'], signal)
	assert.equal(discounted?.price, 120)

	let vector = [1, 0, 0]
	let exact = await products.knn(
		{
			field: 'embedding',
			vector,
			similarity: 'cosine',
			filter: {
				category: 'headphones',
				$or: [{ price: { lte: 125 } }, { name: 'Studio Pro' }],
			},
			select: ['name', 'price'],
			limit: 5,
		},
		signal
	)

	assert.equal(exact.length, 2)
	assert.equal(exact[0]?.id, 'm1')
	assert.equal(exact[1]?.id, 'm3')
	console.log('Exact matches', exact)

	await products.createIndex('byCategory', signal)
	await products.validate(signal)

	let nearby = await products.ann(
		{
			index: 'byCategory',
			vector,
			prefix: { category: 'headphones' },
			searchTopSize: 2,
			select: ['name', 'category'],
			limit: 2,
		},
		signal
	)

	assert(nearby.length > 0)
	for (let hit of nearby) {
		assert.equal(hit.fields.category, 'headphones')
	}
	console.log('Similar headphones', nearby)
} finally {
	await client.retrySession({ signal: AbortSignal.timeout(15_000) }, (session) => {
		return session.execute(`DROP TABLE ${identifier(table)}`)
	})
}
