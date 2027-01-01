import assert from 'node:assert/strict'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection, defineCollection } from '@ydbjs/search'
import { Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { temporaryTable } from './temporary-table.js'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)
await using table = temporaryTable(sql, 'knowledge')

let signal = AbortSignal.timeout(120_000)

// Requires HybridRank and full-text indexes with prefix columns.
let definition = defineCollection({
	table: table.name,
	primaryKey: ['language', 'articleId'],

	fields: {
		language: new Utf8Type(),
		articleId: new Uint64Type(),
		title: new Utf8Type(),
		year: new Uint32Type(),
		embedding: { vector: Float32Vector, dimensions: 3 },
	},

	indexes: {
		titleByLanguage: {
			kind: 'fulltext',
			field: 'title',
			prefix: ['language'],
		},

		embeddingByLanguage: {
			kind: 'vector',
			field: 'embedding',
			prefix: ['language'],
			similarity: 'cosine',
			levels: 1,
			clusters: 2,
		},
	},
})

await using articles = new SearchCollection(sql, definition)

await articles.create(signal)

let imported = await articles.import(
	[
		{ articleId: 1n, title: 'Сбой питания', language: 'ru', year: 2025, embedding: [1, 0, 0] },
		{ articleId: 2n, title: 'Сбой сети', language: 'ru', year: 2022, embedding: [9, 1, 0] },
		{ articleId: 3n, title: 'Перезапуск', language: 'ru', year: 2026, embedding: [4, 1, 0] },
		{ articleId: 1n, title: 'Power outage', language: 'en', year: 2025, embedding: [1, 0, 0] },
		{ articleId: 2n, title: 'Network issue', language: 'en', year: 2026, embedding: [0, 0, 1] },
	],
	{ batchSize: 2 },
	signal
)

assert.equal(imported, 5)

let russian = { language: 'ru', articleId: 1n }
let english = { language: 'en', articleId: 1n }

await articles.patch(english, { title: 'Power failure' }, signal)

let translations = await articles.get([russian, english], { fields: ['title'] }, signal)
assert.deepEqual(
	translations.map((row) => row.title),
	['Сбой питания', 'Power failure']
)

let page = await articles.getRange(
	{
		filter: { language: 'ru', articleId: { gt: 1n } },
		fields: ['title'],
		limit: 2,
	},
	signal
)

assert.deepEqual(
	page.map((article) => article.articleId),
	[2n, 3n]
)
console.log('Next articles in Russian', page)

let { titleByLanguage, embeddingByLanguage } = articles.indexes

await titleByLanguage.create(signal)
await articles.validate({ indexes: ['titleByLanguage'] }, signal)

await embeddingByLanguage.create(signal)
await articles.validate(signal)

let text = 'сбой'
let prefix = { language: 'ru' }
let recent = { year: { gte: 2024 } }

let lexical = await titleByLanguage.search(
	{
		text,
		prefix,
		filter: recent,
		fields: ['title'],
		limit: 5,
	},
	signal
)

assert.equal(lexical.length, 1)
assert.equal(lexical[0]?.key.language, russian.language)
assert.equal(lexical[0]?.key.articleId, russian.articleId)

console.log('BM25 matches', lexical)

// Both branches search Russian documents. The year constraint applies after fusion.
let hybrid = await articles.hybrid(
	{
		text,
		vector: [1, 0, 0],
		prefix,
		candidateFilter: recent,
		fields: ['title', 'year'],
		limit: 5,
	},
	signal
)

assert(hybrid.length > 0)

for (let hit of hybrid) {
	assert.equal(hit.key.language, 'ru')
	assert(hit.fields.year >= 2024)
}

console.log('Hybrid ranking', hybrid)

let englishRows = translations.filter((row) => row.language === 'en')
await articles.delete(englishRows.map(articles.keyOf), signal)

let remaining = await articles.get([english, russian], { fields: ['title'] }, signal)
assert.equal(remaining.length, 1)
assert.equal(remaining[0]?.language, 'ru')
