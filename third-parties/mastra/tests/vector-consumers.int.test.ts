import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { MessageList } from '@mastra/core/agent'
import { type MastraDBMessage, MockMemory } from '@mastra/core/memory'
import { SemanticRecall } from '@mastra/core/processors'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore } from '@mastra/core/storage'
import type { MastraEmbeddingModel } from '@mastra/core/vector'
import { LocalFilesystem, Workspace } from '@mastra/core/workspace'
import { Memory } from '@mastra/memory'
import { expect, inject, test } from 'vitest'

import { YDBVector } from '../src/index.ts'

// Expose the two protected hooks used by Mastra's memory and its recall processor.
class TestMemory extends MockMemory {
	createIndex() {
		return this.createEmbeddingIndex(2)
	}

	messages() {
		return this.getMemoryStore()
	}
}

function message(id: string, text: string): MastraDBMessage {
	return {
		id,
		role: 'user',
		createdAt: new Date(),
		threadId: 'current',
		resourceId: 'user',
		content: { format: 2, parts: [{ type: 'text', text }] },
	}
}

let embedder: MastraEmbeddingModel<string> = {
	specificationVersion: 'v2',
	provider: 'local',
	modelId: 'memory-test',
	maxEmbeddingsPerCall: 256,
	supportsParallelCalls: true,
	doEmbed: async ({ values }) => ({
		embeddings: values.map((text) => (text === 'question' ? [1, 0] : [1, 1])),
	}),
}

test('Memory and SemanticRecall share an index and scope the nearest hit before topK', async ({
	signal,
}) => {
	await using vector = new YDBVector({
		id: randomUUID(),
		connectionString: inject('connectionString'),
	})
	let memory = new TestMemory({ vector, embedder })
	let { indexName } = await memory.createIndex()

	try {
		let storage = await memory.messages()
		let thread = await memory.createThread({
			threadId: 'current',
			resourceId: 'user',
			metadata: { project: 'docs' },
		})
		let requestContext = new RequestContext()
		requestContext.set('MastraMemory', { thread, resourceId: thread.resourceId })

		let saved = message('saved', 'an earlier conversation')
		await memory.saveMessages({ messages: [saved] })

		let config = { vector, embedder, storage, indexName, topK: 1, messageRange: 0 }
		let abort = (reason?: string): never => {
			throw new Error(reason)
		}
		let writer = new SemanticRecall(config)

		await writer.processOutputResult({ messages: [saved], requestContext, abort })

		// Scope, project and JSON type must all match before the single nearest result is chosen.
		await vector.upsert({
			indexName,
			ids: ['private', 'same', 'array'],
			vectors: [
				[1, 0],
				[1, 0],
				[1, 0],
			],
			metadata: [
				{
					thread_id: 'other',
					resource_id: 'other',
					message_id: 'private',
					project: 'docs',
				},
				{
					thread_id: 'current',
					resource_id: 'user',
					message_id: 'same',
					project: 'private',
				},
				{
					thread_id: ['current'],
					resource_id: ['user'],
					message_id: 'array',
					project: 'docs',
				},
			],
			signal,
		})

		for (let scope of ['thread', 'resource'] as const) {
			let recall = new SemanticRecall({ ...config, scope, filter: { project: 'docs' } })
			let messageList = new MessageList()

			// oxlint-disable-next-line no-await-in-loop
			await recall.processInput({
				messages: [message('query', 'question')],
				messageList,
				requestContext,
				abort,
			})

			expect(messageList.get.all.db().map((m) => m.id)).toEqual(['saved'])
		}
	} finally {
		await vector.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
	}
})

test.for([{}, { maxGroupRows: 64 }])(
	'Memory deletes whole messages and threads across pages (%j)',
	async (options, { signal }) => {
		await using vector = new YDBVector({
			id: randomUUID(),
			connectionString: inject('connectionString'),
			...options,
		})

		let memory = new Memory({
			storage: new InMemoryStore(),
			vector,
			embedder,
			options: {
				lastMessages: 0,
				semanticRecall: { scope: 'thread', topK: 1, messageRange: 0, maxChunkChars: 8 },
			},
		})

		try {
			await memory.createThread({ threadId: 'current', resourceId: 'user' })
			await memory.createThread({ threadId: 'other', resourceId: 'user' })
			let messages = Array.from({ length: 65 }, (_, i) =>
				message('m-' + i, i === 0 ? 'a'.repeat(8 * 257) : 'row ' + i)
			)
			let remaining = message('remaining', 'b'.repeat(8 * 257))
			let other = { ...message('other', 'keep'), threadId: 'other' }

			await memory.saveMessages({ messages: [...messages, remaining] })
			await memory.saveMessages({ messages: [other] })
			await memory.settled()

			let [indexName] = await vector.listIndexes(signal)
			assert(indexName)
			let count = async () => (await vector.describeIndex({ indexName, signal })).count
			let before = await count()

			await memory.deleteMessages(messages.map((entry) => entry.id))
			await memory.settled()

			let after = await count()
			expect(before - after).toBe(257 + 64)
			expect(after).toBe(257 + 1)

			await memory.deleteThread('current')
			await memory.settled()

			expect(await count()).toBe(1)
			let hits = await vector.query({ indexName, queryVector: [1, 0], signal })
			expect(hits[0]?.metadata).toMatchObject({ message_id: 'other', thread_id: 'other' })
		} finally {
			await memory.settled()
			let cleanup = AbortSignal.timeout(15_000)
			let indexes = await vector.listIndexes(cleanup)
			await Promise.all(
				indexes.map((indexName) => vector.deleteIndex({ indexName, signal: cleanup }))
			)
		}
	}
)

test('Workspace indexes optional metadata and excludes skill-scoped hits before topK', async ({
	signal,
}) => {
	await using vectorStore = new YDBVector({
		id: randomUUID(),
		connectionString: inject('connectionString'),
	})
	let indexName = 'files'
	let workspace = new Workspace({
		filesystem: new LocalFilesystem({ basePath: process.cwd(), readOnly: true }),
		vectorStore,
		embedder: async (text: string) => (text === 'guide' ? [1, 1] : [1, 0]),
		searchIndexName: indexName,
	})

	try {
		await workspace.index('article.txt', 'guide')
		await workspace.index('private.txt', 'private', { metadata: { skillScope: 'restricted' } })
		await workspace.index('null.txt', 'null', { metadata: { skillScope: null } })

		let hits = await workspace.search('query', { mode: 'vector', topK: 1 })

		expect(hits).toMatchObject([{ id: 'article.txt', content: 'guide' }])
		expect(await vectorStore.describeIndex({ indexName, signal })).toMatchObject({ count: 3 })
	} finally {
		await workspace.destroy()
		await vectorStore.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
	}
})

test('JSON string comparison is exact for queries and bounded message deletion', async ({
	signal,
}) => {
	await using store = new YDBVector({
		id: randomUUID(),
		connectionString: inject('connectionString'),
		maxGroupRows: 2,
	})
	let indexName = 'scope'
	await store.createIndex({ indexName, dimension: 2, signal })

	try {
		await store.upsert({
			indexName,
			ids: ['string', 'number', 'array', 'missing', 'null', 'chunk-a', 'chunk-b'],
			vectors: [
				[1, 0],
				[1, 0],
				[1, 0],
				[1, 0],
				[1, 0],
				[1, 0],
				[1, 0],
			],
			metadata: [
				{ message_id: '1' },
				{ message_id: 1 },
				{ message_id: ['1'] },
				{ message_id: undefined },
				{ message_id: null },
				{ message_id: '3', thread_id: 'thread', jsonPath: 'a', eq: 'b' },
				{ message_id: '3', thread_id: 'thread', skillScope: null },
			],
			signal,
		})

		let query = { indexName, queryVector: [1, 0], signal }
		let filter = { message_id: { $in: ['1', '2'] } }
		let hits = await store.query({ ...query, filter })
		expect(hits.map((hit) => hit.id)).toEqual(['string'])

		let missing = await store.query({ ...query, filter: { message_id: { $exists: false } } })
		expect(missing.map((hit) => hit.id)).toEqual(['missing'])

		let visible = await store.query({
			...query,
			filter: { thread_id: 'thread', skillScope: { $exists: false } },
		})
		expect(visible.map((hit) => hit.id)).toEqual(['chunk-a'])

		let literal = await store.query({ ...query, filter: { jsonPath: 'a', eq: 'b' } })
		expect(literal.map((hit) => hit.id)).toEqual(['chunk-a'])

		let overBudget = { message_id: { $in: ['1', '3'] } }
		await expect(
			store.deleteVectors({ indexName, filter: overBudget, signal })
		).rejects.toThrow(/maxRows/)
		await expect(
			store.deleteVectors({ indexName, filter: { typo: { $ne: 'ignore' } }, signal })
		).rejects.toThrow(/declared/)
		expect(await store.describeIndex({ indexName, signal })).toMatchObject({ count: 7 })

		await store.deleteVectors({
			indexName,
			filter: { thread_id: 'thread', message_id: '3' },
			signal,
		})
		expect(await store.query({ ...query, filter: { message_id: '3' } })).toEqual([])
		expect(await store.describeIndex({ indexName, signal })).toMatchObject({ count: 5 })

		await store.deleteVectors({ indexName, filter, signal })
		expect(await store.query({ ...query, filter })).toEqual([])
		expect(await store.describeIndex({ indexName, signal })).toMatchObject({ count: 4 })
	} finally {
		await store.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
	}
})
