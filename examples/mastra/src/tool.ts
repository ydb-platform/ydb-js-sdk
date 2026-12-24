import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { YDBVector, createYDBSearchTool } from '@ydbjs/mastra'
import { query } from '@ydbjs/query'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a test database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver, { poolOptions: { maxSize: 1 } })
let store = new YDBVector({ id: 'support', sql })
let indexName = 'articles_' + randomUUID()
let signal = AbortSignal.timeout(60_000)

// Deterministic coordinates keep this example independent of an embedding provider.
function embed(text: string) {
	return text.toLowerCase().includes('restore') ? [0, 1] : [1, 0]
}

await store.createIndex({ indexName, dimension: 2, metadataFields: ['visibility'], signal })

try {
	let articles = [
		{ id: 'backup', text: 'Create a backup.', visibility: 'public' },
		{ id: 'restore', text: 'Restore a snapshot.', visibility: 'public' },
		{ id: 'internal', text: 'Restore an internal environment.', visibility: 'private' },
	]
	await store.upsert({
		indexName,
		ids: articles.map((article) => article.id),
		vectors: articles.map((article) => embed(article.text)),
		metadata: articles.map(({ text, visibility }) => ({ text, visibility })),
		signal,
	})

	let table = sql.identifier(store.tableName(indexName))
	let [counts] = await sql<[{ total: bigint }]>`SELECT COUNT(*) AS total FROM ${table}`.signal(
		signal
	)
	assert.equal(counts[0]?.total, 3n)

	let tool = createYDBSearchTool({
		id: 'search-guides',
		description: 'Find a public support article.',
		search: (text, operation) => {
			return store.query({
				indexName,
				queryVector: embed(text),
				filter: { visibility: 'public' },
				topK: 2,
				signal: operation,
			})
		},
		passage: ({ id, metadata }) => {
			let text: unknown = metadata?.['text']
			assert(typeof text === 'string', 'Expected article text')
			return { id, text }
		},
	})

	assert(tool.execute)
	let passages = await tool.execute({ text: 'How do I restore data?' }, { abortSignal: signal })
	assert.deepEqual(passages, [
		{ id: 'restore', text: 'Restore a snapshot.' },
		{ id: 'backup', text: 'Create a backup.' },
	])
	console.log('Public passages', passages)
} finally {
	await store.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
}
