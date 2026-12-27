import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Mastra } from '@mastra/core/mastra'
import { YDBVector } from '@ydbjs/mastra'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a test database with schema write access.')
let signal = AbortSignal.timeout(60_000)

await using ydb = new YDBVector({ id: 'knowledge', connectionString })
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
		ids: ['backup', 'restore', 'recovery', 'internal'],
		vectors: [
			[1, 0],
			[0, 1],
			[0, 1],
			[0, 1],
		],
		metadata: [
			{ language: 'en', text: 'Take a snapshot.' },
			{ language: 'en', text: 'Restore a backup.' },
			{ language: 'fr', text: 'Restaurer une sauvegarde.' },
			{ language: 'en', skillScope: 'admin', text: 'Restore an internal snapshot.' },
		],
		signal,
	})

	let hits = await store.query({
		indexName,
		queryVector: [0, 1],
		filter: { language: 'en', skillScope: { $exists: false } },
		topK: 2,
		signal,
	})

	assert.deepEqual(
		hits.map((hit) => hit.id),
		['restore', 'backup']
	)
	console.log('Unscoped English guides', hits)

	await store.updateVector({
		indexName,
		id: 'restore',
		update: { metadata: { language: 'en', text: 'Restore the latest backup.' } },
		signal,
	})

	await store.deleteVector({ indexName, id: 'backup', signal })

	let stats = await store.describeIndex({ indexName, signal })
	assert.equal(stats.count, 3)
	console.log('Updated index', stats)
} finally {
	await store.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
}
