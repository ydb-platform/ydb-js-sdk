import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { YDBRetriever, YDBVectorStore } from '@ydbjs/langchain'

let connectionString = process.env.YDB_CONNECTION_STRING
assert(
	connectionString,
	'Set YDB_CONNECTION_STRING to a test database with full-text and hybrid search.'
)

let table = 'examples/langchain/guides_' + randomUUID().replaceAll('-', '')
let signal = AbortSignal.timeout(120_000)
let fullTextIndexName = 'documentText'

// Local vectors put the snapshot first in ANN and the exact text match first in hybrid search.
function encode(text) {
	if (/recover/i.test(text)) {
		return [1, 0.2]
	}

	if (/backup|snapshot/i.test(text)) {
		return [1, 0]
	}

	return [0, 1]
}

let embeddings = {
	embedDocuments: async (texts) => texts.map(encode),
	embedQuery: async (text) => encode(text),
}

await using store = new YDBVectorStore(embeddings, {
	connectionString,
	table,
	embeddingModel: 'local-guides-v1',
	indexEnabled: true,
	indexName: 'documentEmbedding',
	fullTextIndexName,
	indexVectorDimension: 2,
	indexConfigLevels: 1,
	indexConfigClusters: 2,
	indexTreeSearchTopSize: 2,
})

try {
	await store.addDocuments(
		[
			{ id: 'backup', pageContent: 'Recover from backup', metadata: { source: 'manual' } },
			{ id: 'snapshot', pageContent: 'Restore a snapshot', metadata: { source: 'faq' } },
			{ id: 'metrics', pageContent: 'Collect metrics', metadata: { source: 'manual' } },
		],
		{ signal }
	)

	await store.createFullTextIndex({ signal })
	await store.createVectorIndex({ signal })

	let vector = store.asRetriever({ k: 2 })
	let diverse = store.asRetriever({
		searchType: 'mmr',
		k: 2,
		searchKwargs: { fetchK: 3, lambda: 0.3 },
	})
	let hybrid = store.asRetriever({ searchType: 'hybrid', k: 2 })

	await using lexical = new YDBRetriever({
		connectionString,
		table,
		mode: 'fulltext',
		fullTextIndexName,
		filter: { source: 'manual' },
		k: 2,
	})

	let question = 'backup'
	let matches = await lexical.invoke(question, { signal })
	let neighbors = await vector.invoke(question, { signal })
	let selected = await diverse.invoke(question, { signal })
	let passages = await hybrid.invoke(question, { signal })

	let textIds = matches.map((doc) => doc.id)
	let vectorIds = neighbors.map((doc) => doc.id)
	let diverseIds = selected.map((doc) => doc.id)
	let hybridIds = passages.map((doc) => doc.id)

	console.log('BM25 in manuals', textIds)
	console.log('ANN', vectorIds)
	console.log('MMR', diverseIds)
	console.log('Hybrid', hybridIds)

	assert.deepEqual(textIds, ['backup'])
	assert.deepEqual(vectorIds, ['snapshot', 'backup'])
	assert.deepEqual(diverseIds, ['snapshot', 'metrics'])
	assert.deepEqual(hybridIds, ['backup', 'snapshot'])
} finally {
	await store.drop({ signal: AbortSignal.timeout(15_000) })
}
