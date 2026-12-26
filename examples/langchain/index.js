import { randomUUID } from 'node:crypto'

import { Document } from '@langchain/core/documents'
import { OpenAIEmbeddings } from '@langchain/openai'
import { YDBSearchStrategy, YDBVectorStore } from '@ydbjs/langchain'

let connectionString = process.env.YDB_CONNECTION_STRING || 'grpc://localhost:2136/local'

let table = 'examples/langchain/documents_' + randomUUID().replaceAll('-', '')

let embeddings = new OpenAIEmbeddings({
	model: 'text-embedding-3-small',
	apiKey: process.env.OPENAI_API_KEY,
})

await using store = new YDBVectorStore(embeddings, { connectionString, table })

// ── Insert documents ────────────────────────────────────────────────────────

let docs = [
	new Document({
		pageContent: 'YDB is a distributed SQL database',
		metadata: { source: 'docs', lang: 'en' },
	}),
	new Document({
		pageContent: 'LangChain simplifies building LLM applications',
		metadata: { source: 'docs', lang: 'en' },
	}),
	new Document({
		pageContent: 'Vector search finds semantically similar content',
		metadata: { source: 'wiki', lang: 'en' },
	}),
	new Document({
		pageContent: 'YDB поддерживает векторный поиск через KNN UDF',
		metadata: { source: 'docs', lang: 'ru' },
	}),
]

try {
	let ids = await store.addDocuments(docs)
	console.log('Inserted IDs:', ids)

	// ── Similarity search ───────────────────────────────────────────────────────

	let results = await store.similaritySearchWithScore('distributed database', 3)
	console.log('\nTop matches for "distributed database":')
	for (let [doc, score] of results) {
		console.log(`  [${score.toFixed(4)}] ${doc.pageContent}`)
	}

	// ── Metadata filter ─────────────────────────────────────────────────────────

	let enDocs = await store.similaritySearch('database', 10, { source: 'docs', lang: 'en' })
	console.log('\nEnglish docs-source results:')
	for (let doc of enDocs) {
		console.log(`  ${doc.pageContent}`)
	}

	// ── Delete ──────────────────────────────────────────────────────────────────

	await store.delete({ ids: [ids[2]] })
	console.log('\nDeleted one document. Remaining count after search:')

	let remaining = await store.similaritySearch('content', 10)
	console.log(' ', remaining.length, 'documents')
} finally {
	await store.drop({ signal: AbortSignal.timeout(15_000) })
}

// ── Search strategies ───────────────────────────────────────────────────────

await using distStore = new YDBVectorStore(embeddings, {
	connectionString,
	table: table + '_dist',
	strategy: YDBSearchStrategy.CosineDistance,
})

try {
	await distStore.addDocuments([
		new Document({ pageContent: 'alpha', metadata: {} }),
		new Document({ pageContent: 'beta', metadata: {} }),
	])

	let distResults = await distStore.similaritySearchWithScore('alpha', 2)
	console.log('\nCosineDistance results (lower = closer):')
	for (let [doc, score] of distResults) {
		console.log(`  [${score.toFixed(4)}] ${doc.pageContent}`)
	}
} finally {
	await distStore.drop({ signal: AbortSignal.timeout(15_000) })
}
