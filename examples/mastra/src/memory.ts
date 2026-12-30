import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { InMemoryStore } from '@mastra/core/storage'
import type { MastraEmbeddingModel } from '@mastra/core/vector'
import { Memory } from '@mastra/memory'
import { YDBVector } from '@ydbjs/mastra'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a test database with schema write access.')

// The other thread has a closer vector. Filtering after topK would lose the authorized hit.
let embedder: MastraEmbeddingModel<string> = {
	specificationVersion: 'v2',
	provider: 'local',
	modelId: 'memory-example',
	maxEmbeddingsPerCall: 256,
	supportsParallelCalls: true,
	doEmbed: async ({ values }) => ({
		embeddings: values.map((text) => (text.includes('snapshot') ? [1, 0] : [1, 1])),
		usage: { tokens: values.length },
	}),
}

await using vector = new YDBVector({
	id: randomUUID(),
	connectionString,
})

let memory = new Memory({
	storage: new InMemoryStore(),
	vector,
	embedder,
	options: {
		lastMessages: 0,
		semanticRecall: { scope: 'thread', topK: 1, messageRange: 0 },
	},
})

async function remember(threadId: string, resourceId: string, text: string) {
	await memory.createThread({ threadId, resourceId })
	await memory.saveMessages({
		messages: [
			{
				id: 'msg-' + threadId,
				role: 'user',
				threadId,
				resourceId,
				createdAt: new Date(),
				content: { format: 2, parts: [{ type: 'text', text }] },
			},
		],
	})
}

try {
	await remember('manual', 'alice', 'Restore the backup.')
	await remember('private', 'bob', 'Private snapshot.')

	let result = await memory.recall({
		threadId: 'manual',
		resourceId: 'alice',
		vectorSearchString: 'Recover a snapshot',
	})

	let ids = result.messages.map((message) => message.id)
	assert.deepEqual(ids, ['msg-manual'])
	console.log('Recalled messages', ids)

	await memory.deleteMessages(ids)
	await memory.settled()

	let [indexName] = await vector.listIndexes()
	assert(indexName)
	assert.equal((await vector.describeIndex({ indexName })).count, 1)

	await memory.deleteThread('private')
	await memory.settled()
	assert.equal((await vector.describeIndex({ indexName })).count, 0)
} finally {
	await memory.settled()

	let signal = AbortSignal.timeout(15_000)
	let indexes = await vector.listIndexes(signal)
	await Promise.all(indexes.map((indexName) => vector.deleteIndex({ indexName, signal })))
}
