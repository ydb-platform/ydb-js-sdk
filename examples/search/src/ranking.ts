import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection, mmr, rerank } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)

let table = `guides_${randomUUID().replaceAll('-', '')}`
let signal = AbortSignal.timeout(120_000)

await using guides = new SearchCollection(sql, {
	table,
	id: new Utf8Type(),

	fields: {
		title: new Utf8Type(),
		language: new Utf8Type(),
		features: { vector: Float32Vector, dimensions: 2 },
	},
})

await guides.create(signal)

try {
	await guides.upsert(
		[
			{ id: 'backup', title: 'Create a backup', language: 'en', features: [1, 0] },
			{ id: 'schedule', title: 'Schedule a backup', language: 'en', features: [10, 1] },
			{ id: 'restore', title: 'Restore from a backup', language: 'en', features: [0, 1] },
			{ id: 'sauvegarde', title: 'Créer une sauvegarde', language: 'fr', features: [1, 0] },
		],
		signal
	)

	let vector = [1, 0]
	let candidates = await guides.knn(
		{
			field: 'features',
			similarity: 'cosine',
			vector,
			filter: { language: 'en' },
			fields: ['title', 'features'],
			limit: 3,
		},
		signal
	)

	assert.equal(candidates[1]?.id, 'schedule')

	let diverse = await mmr(
		candidates,
		{
			vector,
			getVector: (hit) => {
				return hit.fields.features
			},
			lambda: 0.3,
			limit: 2,
		},
		signal
	)

	assert.equal(diverse[1]?.id, 'restore')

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
	assert.equal(hit.id, 'restore')
	assert.equal(hit.score, 0)
	assert.equal(rerankScore, 2)

	console.log('Top guide', hit.fields.title, { cosine: hit.score, rerankScore })
} finally {
	await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
}
