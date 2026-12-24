import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Mastra } from '@mastra/core/mastra'
import { Driver } from '@ydbjs/core'
import { YDBVector } from '@ydbjs/mastra'
import { QueryClient } from '@ydbjs/query'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a test database with schema write access.')

using driver = new Driver(connectionString)
await using queryClient = new QueryClient(driver)
let signal = AbortSignal.timeout(60_000)
let ydb = new YDBVector({ id: 'knowledge', queryClient })
let mastra = new Mastra({ vectors: { ydb }, logger: false })
let store = mastra.getVector('ydb')
let indexName = 'guides_' + randomUUID()

await store.createIndex({
	indexName,
	dimension: 2,
	metric: 'cosine',
	metadataFields: ['language'],
	signal,
})

try {
	await store.upsert({
		indexName,
		ids: ['backup', 'restore', 'recovery'],
		vectors: [
			[1, 0],
			[0, 1],
			[0, 1],
		],
		metadata: [
			{ language: 'en', text: 'Take a snapshot.' },
			{ language: 'en', text: 'Restore a backup.' },
			{ language: 'fr', text: 'Restaurer une sauvegarde.' },
		],
		signal,
	})

	let hits = await store.query({
		indexName,
		queryVector: [0, 1],
		filter: { language: 'en' },
		topK: 2,
		signal,
	})

	assert.deepEqual(
		hits.map((hit) => hit.id),
		['restore', 'backup']
	)
	console.log('English guides', hits)

	await store.updateVector({
		indexName,
		id: 'restore',
		update: { metadata: { language: 'en', text: 'Restore the latest backup.' } },
		signal,
	})
	await store.deleteVector({ indexName, id: 'backup', signal })

	let reader = new YDBVector({ id: 'knowledge', queryClient, disableInit: true })
	let stats = await reader.describeIndex({ indexName, signal })
	assert.equal(stats.count, 2)
	console.log('Reopened index', stats)
} finally {
	await store.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
}
