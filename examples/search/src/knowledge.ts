import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { QueryClient, identifier } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using client = new QueryClient(driver)
let table = `knowledge_${randomUUID().replaceAll('-', '')}`
let signal = AbortSignal.timeout(120_000)

// Requires HybridRank and full-text indexes with prefix columns.
await using articles = new SearchCollection(client, {
	table,
	id: new Uint64Type(),
	fields: {
		title: new Utf8Type(),
		language: new Utf8Type(),
		year: new Uint32Type(),
		embedding: { vector: Float32Vector, dimensions: 3 },
	},
	indexes: {
		lexical: {
			kind: 'fulltext',
			field: 'title',
			prefix: ['language'],
			ranking: 'bm25',
			tokenizer: 'standard',
			lowercase: true,
		},
		semantic: {
			kind: 'vector',
			field: 'embedding',
			prefix: ['language'],
			similarity: 'cosine',
			levels: 1,
			clusters: 2,
		},
	},
})

await articles.create(signal)

try {
	await articles.upsert(
		[
			{ id: 1n, title: 'Сбой питания', language: 'ru', year: 2025, embedding: [1, 0, 0] },
			{ id: 2n, title: 'Сбой сети', language: 'ru', year: 2022, embedding: [9, 1, 0] },
			{ id: 3n, title: 'Перезапуск', language: 'ru', year: 2026, embedding: [4, 1, 0] },
			{ id: 4n, title: 'Power outage', language: 'en', year: 2025, embedding: [1, 0, 0] },
			{ id: 5n, title: 'Monitoring', language: 'en', year: 2026, embedding: [0, 0, 1] },
		],
		signal
	)

	await articles.createIndex('lexical', signal)
	await articles.createIndex('semantic', signal)
	await articles.validate(signal)

	let text = 'сбой'
	let prefix = { language: 'ru' }
	let recent = { year: { gte: 2024 } }

	let lexical = await articles.fulltext(
		{
			index: 'lexical',
			text,
			prefix,
			filter: recent,
			select: ['title'],
			limit: 5,
		},
		signal
	)

	assert.equal(lexical.length, 1)
	assert.equal(lexical[0]?.id, 1n)
	console.log('BM25 matches', lexical)

	// Both branches search Russian documents. The year constraint applies after fusion.
	let hybrid = await articles.hybrid(
		{
			text: { index: 'lexical', text, candidates: 20 },
			vector: { index: 'semantic', vector: [1, 0, 0], candidates: 20, searchTopSize: 2 },
			prefix,
			candidateFilter: recent,
			select: ['title', 'year', 'language'],
			limit: 5,
		},
		signal
	)

	assert(hybrid.length > 0)
	for (let hit of hybrid) {
		assert.equal(hit.fields.language, 'ru')
		assert(hit.fields.year >= 2024)
	}
	console.log('Hybrid ranking', hybrid)
} finally {
	await client.retrySession({ signal: AbortSignal.timeout(15_000) }, (session) => {
		return session.execute(`DROP TABLE ${identifier(table)}`)
	})
}
