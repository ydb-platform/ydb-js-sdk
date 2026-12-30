import assert from 'node:assert/strict'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection, rerank } from '@ydbjs/search'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { temporaryTable } from './temporary-table.js'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)
await using table = temporaryTable(sql, 'guides')

let signal = AbortSignal.timeout(120_000)

await using guides = new SearchCollection(sql, {
	table: table.name,
	primaryKey: ['id'],

	fields: {
		id: new Utf8Type(),
		title: new Utf8Type(),
		metadata: new JsonType(),
		features: { vector: Float32Vector, dimensions: 2 },
	},
})

await guides.create(signal)

await guides.upsert(
	[
		{
			id: 'backup',
			title: 'Create a backup',
			metadata: { language: 'en' },
			features: [1, 0],
		},
		{
			id: 'schedule',
			title: 'Schedule a backup',
			metadata: { language: 'en' },
			features: [10, 1],
		},
		{
			id: 'restore',
			title: 'Restore from a backup',
			metadata: { language: 'en' },
			features: [0, 1],
		},
		{
			id: 'internal',
			title: 'Internal backup',
			metadata: { language: 'en', skillScope: 'admin' },
			features: [1, 0],
		},
		{
			id: 'sauvegarde',
			title: 'Créer une sauvegarde',
			metadata: { language: 'fr' },
			features: [1, 0],
		},
	],
	signal
)

let vector = [1, 0]
let diverse = await guides.knn(
	{
		field: 'features',
		similarity: 'cosine',
		vector,
		filter: { metadata: { language: 'en', skillScope: { exists: false } } },
		fields: ['title'],
		limit: 2,
		mmr: { fetchK: 3, lambda: 0.3 },
	},
	signal
)

assert.equal(diverse[0]?.key, 'backup')
assert.equal(diverse[1]?.key, 'restore')

let results = await rerank(
	diverse,
	{
		query: 'restore backup',
		getText: (hit) => {
			return hit.fields.title
		},
		limit: 1,

		// Local term coverage keeps the example independent of an external model.
		score: async (queryText, titles, operation) => {
			operation.throwIfAborted()
			let terms = queryText.toLowerCase().split(/\s+/)

			return titles.map((title) => {
				let words = title.toLowerCase().split(/\s+/)

				return terms.filter((term) => {
					return words.includes(term)
				}).length
			})
		},
	},
	signal
)

assert(results[0])

let { hit, rerankScore } = results[0]
assert.equal(hit.key, 'restore')
assert.equal(hit.score, 0)
assert.equal(rerankScore, 2)

console.log('Top guide', hit.fields.title, { cosine: hit.score, rerankScore })
