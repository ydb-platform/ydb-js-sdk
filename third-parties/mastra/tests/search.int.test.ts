import { Agent } from '@mastra/core/agent'
import type { MastraModelConfig } from '@mastra/core/llm'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test } from 'vitest'

import { createYDBSearchTool } from '../src/index.ts'

test('the tool scopes a composite key to the authorized workspace', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)

	let table = 'mastra_guides_' + crypto.randomUUID().replaceAll('-', '')
	await using guides = new SearchCollection(sql, {
		table,
		primaryKey: ['workspace', 'guideId'],
		fields: {
			workspace: new Utf8Type(),
			guideId: new Utf8Type(),
			body: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await guides.create(signal)

	try {
		await guides.upsert(
			[
				{ guideId: 'a', workspace: 'private', body: 'Internal', embedding: [1, 0] },
				{ guideId: 'a', workspace: 'public', body: 'Guide', embedding: [0, 1] },
			],
			signal
		)

		let tool = createYDBSearchTool({
			id: 'search-guides',
			description: 'Search public guides.',
			search: (text, operation) => {
				let vector = text === 'guide' ? [1, 0] : [0, 1]

				return guides.knn(
					{
						field: 'embedding',
						vector,
						similarity: 'cosine',
						filter: { workspace: 'public' },
						fields: ['body'],
						limit: 1,
					},
					operation
				)
			},
			passage: ({ key, fields }) => ({ id: key.guideId, text: fields.body }),
		})

		let execute = tool.execute!
		expect(await execute({ text: 'guide' }, { abortSignal: signal })).toEqual([
			{ id: 'a', text: 'Guide' },
		])

		await guides.patch({ workspace: 'public', guideId: 'a' }, { body: 'New guide' }, signal)

		let [other] = await guides.get([{ workspace: 'private', guideId: 'a' }], signal)
		expect(other?.body).toBe('Internal')

		expect(await execute({ text: 'guide' }, { abortSignal: signal })).toEqual([
			{ id: 'a', text: 'New guide' },
		])
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})

// Capture what Mastra sends to the model after the tool call, including validation failures.
function searchModel() {
	let output: unknown
	let usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }

	let model: MastraModelConfig = {
		specificationVersion: 'v2',
		provider: 'local',
		modelId: 'guides',
		supportedUrls: {},

		async doGenerate({ prompt }) {
			let message = prompt.find((part) => part.role === 'tool')
			if (message) {
				output = message.content[0]?.output

				return {
					content: [{ type: 'text', text: 'done' }],
					finishReason: 'stop',
					usage,
					warnings: [],
				}
			}

			return {
				content: [
					{
						type: 'tool-call',
						toolCallId: 'lookup',
						toolName: 'search',
						input: JSON.stringify({ text: 'guide' }),
					},
				],
				finishReason: 'tool-calls',
				usage,
				warnings: [],
			}
		},

		async doStream() {
			throw new Error('Unexpected streaming request')
		},
	}

	return { model, result: () => output }
}

test('the model sees selected scalars and no rejected JSON values when metadata changes shape', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let table = 'mastra_metadata_' + crypto.randomUUID().replaceAll('-', '')
	await using guides = new SearchCollection(sql, {
		table,
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), metadata: new JsonType(), body: new Utf8Type() },
	})

	await guides.create(signal)

	try {
		let search = createYDBSearchTool({
			id: 'search',
			description: 'Look up a guide.',
			search: (text, operation) => guides.get([text], operation),
			passage: (row) => ({ id: row.id, text: row.body }),
			// A persisted JSON field can drift from the application's expected shape.
			metadata: (row) => ({ source: (row.metadata as { source: string }).source }),
		})

		async function prompt() {
			let { model, result } = searchModel()
			let agent = new Agent({
				id: 'guides',
				name: 'Guides',
				instructions: 'Find the guide.',
				model,
				tools: { search },
			})

			await agent.generate('Find the guide.', { maxSteps: 2, abortSignal: signal })

			return result()
		}

		await guides.upsert(
			[
				{
					id: 'guide',
					body: 'Published guide',
					metadata: { source: 'manual', internalNote: 'draft' },
				},
			],
			signal
		)

		expect(await prompt()).toEqual({
			type: 'json',
			value: [{ id: 'guide', text: 'Published guide', metadata: { source: 'manual' } }],
		})

		await guides.patch(
			'guide',
			{
				metadata: { source: { internalNote: 'draft' } },
			},
			signal
		)

		expect(await prompt()).toEqual({
			type: 'error-text',
			value: 'Invalid YDB search result projection',
		})
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})
