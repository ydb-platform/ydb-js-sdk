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
await using table = temporaryTable(sql, 'pickup')

let signal = AbortSignal.timeout(120_000)

await using products = new SearchCollection(sql, {
	table: table.name,
	primaryKey: ['id'],

	fields: {
		id: new Utf8Type(),
		name: new Utf8Type(),
		price: new Uint32Type(),
		embedding: { vector: Float32Vector, dimensions: 2 },
	},
})

await products.create(signal)
await products.upsert(
	[
		{ id: 'm1', name: 'Studio', price: 120, embedding: [1, 0] },
		{ id: 'm2', name: 'Travel', price: 140, embedding: [4, 1] },
		{ id: 'm3', name: 'Studio Pro', price: 240, embedding: [1, 0] },
	],
	signal
)

let filter = { price: { lte: 150 } }

let similar = await products.knn(
	{
		field: 'embedding',
		similarity: 'cosine',
		vector: [1, 0],
		filter,
		fields: ['name'],
		limit: 5,
	},
	signal
)

assert.deepEqual(
	similar.map((hit) => hit.key),
	['m1', 'm2']
)

console.log('Similar products within budget', similar)

let stock = [
	{ product_id: 'm1', city: 'Kazan', quantity: 0 },
	{ product_id: 'm1', city: 'Moscow', quantity: 2 },
	{ product_id: 'm2', city: 'Kazan', quantity: 3 },
	{ product_id: 'm3', city: 'Kazan', quantity: 1 },
]

let city = 'Kazan'
let [available] = await sql<[{ id: string; name: string }]>`
	SELECT p.id AS id, p.name AS name
	FROM ${products.table} AS p
	INNER JOIN AS_TABLE(${stock}) AS s ON s.product_id = p.id
	WHERE s.city = ${city} AND s.quantity > 0
	  AND ${products.where(filter, { alias: 'p' })}
	ORDER BY p.price
`.signal(signal)

assert.deepEqual(
	available.map((product) => product.id),
	['m2']
)

console.log('Available for pickup within budget', available)
