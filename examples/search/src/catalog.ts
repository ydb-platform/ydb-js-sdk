import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Uint32, Uint32Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)

let table = `catalog_${randomUUID().replaceAll('-', '')}`
let signal = AbortSignal.timeout(120_000)

await using products = new SearchCollection(sql, {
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

	await sql.begin({ signal }, async (tx) => {
		await tx`UPDATE ${sql.identifier(table)} SET price = ${new Uint32(120)} WHERE id = ${'m1'}`

		await products.withTransaction(tx).upsert([nextModel])
	})

	let [discounted] = await products.get(['m1'], { fields: ['price'] }, signal)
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
			fields: ['name', 'price'],
			limit: 5,
		},
		signal
	)

	assert.equal(exact.length, 2)
	assert.equal(exact[0]?.id, 'm1')
	assert.equal(exact[1]?.id, 'm3')

	console.log('Exact matches', exact)

	// A migration can build the index under a staging name before publishing it.
	let path = sql.identifier(table)

	await sql`ALTER TABLE ${path} ADD INDEX building GLOBAL USING vector_kmeans_tree
		ON (category, embedding)
		WITH (similarity="cosine", vector_type="float", vector_dimension=3, levels=1, clusters=2)`.signal(
		signal
	)
	await sql`ALTER TABLE ${path} RENAME INDEX building TO byCategory`.signal(signal)

	await products.validate(signal)
	let actual = await products.describe(signal)

	assert(
		actual.indexes.some((index) => {
			return index.name === 'byCategory' && index.status === 'ready'
		})
	)

	let [candidates] = await sql<[{ id: string }]>`
		PRAGMA ydb.KMeansTreeSearchTopSize = "2";
		SELECT id FROM ${path} VIEW byCategory
		WHERE category = ${'headphones'}
		ORDER BY Knn::CosineSimilarity(embedding, ${new Float32Vector(vector)}) DESC
		LIMIT 2
	`.signal(signal)

	assert(candidates.length > 0)

	let ids = candidates.map(({ id }) => id)
	let reranked = await products.knn(
		{
			field: 'embedding',
			vector,
			distance: 'euclidean',
			filter: { id: { in: ids } },
			fields: ['name', 'price'],
			limit: ids.length,
		},
		signal
	)

	assert.deepEqual(new Set(reranked.map(({ id }) => id)), new Set(ids))

	console.log('Reranked SQL candidates', reranked)

	let nearby = await products.ann(
		{
			vector,
			prefix: { category: 'headphones' },
			searchTopSize: 2,
			fields: ['name', 'category'],
			limit: 2,
		},
		signal
	)

	assert(nearby.length > 0)
	for (let hit of nearby) {
		assert.equal(hit.fields.category, 'headphones')
	}

	console.log('Similar headphones', nearby)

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
} finally {
	await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
}
