import { create } from '@bufbuild/protobuf'
import { DescribeTableResultSchema } from '@ydbjs/api/table'
import { expect, test } from 'vitest'
import { query } from '@ydbjs/query'
import { DocumentStore, SearchCollection } from '@ydbjs/search'
import { BytesType, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { resultPart, startClientServer } from '../../../packages/query/src/client.fixtures.ts'
import { mockTables } from '../../../packages/search/src/table.fixtures.ts'
import { createYDBSearchTool } from './index.ts'

let toolInfo = { id: 'guides', description: 'Search product guides' }

test('input is a bounded string and never overrides application settings', async () => {
	let requests: string[] = []

	let tool = createYDBSearchTool({
		...toolInfo,
		maxQueryLength: 4,
		search: async (text) => {
			requests.push(text)
			return [{ id: 'guide', text, metadata: { internal: true }, embedding: [1, 0] }]
		},
		passage: (hit) => hit,
	})

	let execute = tool.execute!
	let extra = { text: 'copy', tenant: 'other', limit: 500, table: 'private' }

	await expect(execute(extra)).resolves.toMatchObject({ error: true })
	await expect(execute({ text: ' ' })).resolves.toMatchObject({ error: true })
	await expect(execute({ text: 'large' })).resolves.toMatchObject({ error: true })
	await expect(execute({ text: '\ud800' })).resolves.toMatchObject({ error: true })
	expect(requests).toEqual([])

	expect(await execute({ text: 'copy' })).toEqual([{ id: 'guide', text: 'copy' }])
	expect(requests).toEqual(['copy'])
})

test('tool preserves ranking and exact IDs while only exposing selected metadata', async () => {
	let tool = createYDBSearchTool({
		...toolInfo,
		search: async () => [
			{ id: ' b ', text: 'First', source: 'docs', tenant: 'acme' },
			{ id: 'a', text: 'Second', source: 'wiki', tenant: 'acme' },
		],
		passage: (hit) => hit,
		metadata: ({ source }) => ({ source }),
	})

	expect(await tool.execute!({ text: 'query' })).toEqual([
		{ id: ' b ', text: 'First', metadata: { source: 'docs' } },
		{ id: 'a', text: 'Second', metadata: { source: 'wiki' } },
	])
})

test('a failed projection rejects the entire result without returning its values', async () => {
	let hits = [
		{ id: 'a', text: 'Guide' },
		{ id: 'b', text: 'Internal draft' },
	]

	for (let passage of [
		(hit: (typeof hits)[number]) => (hit.id === 'a' ? hit : { ...hit, id: '' }),
		(hit: (typeof hits)[number]) => {
			throw new Error(hit.text)
		},
	]) {
		let tool = createYDBSearchTool({ ...toolInfo, search: async () => hits, passage })

		// oxlint-disable-next-line no-await-in-loop
		await expect(tool.execute!({ text: 'query' })).rejects.toEqual(
			new TypeError('Invalid YDB search result projection')
		)
	}
})

test('cancellation stops waiting for an encoder and does not affect the next invocation', async ({
	signal,
}) => {
	let entered = Promise.withResolvers<AbortSignal>()

	let tool = createYDBSearchTool({
		...toolInfo,
		search: async (text, operation) => {
			if (text === 'slow') {
				entered.resolve(operation)
				return new Promise<never>(() => {})
			}

			return [{ id: 'a', text }]
		},
		passage: (hit) => hit,
	})

	let controller = new AbortController()
	let pending = tool.execute!(
		{ text: 'slow' },
		{ abortSignal: AbortSignal.any([controller.signal, signal]) }
	)
	let operation = await entered.promise

	controller.abort()
	await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
	expect(operation.aborted).toBe(true)

	expect(await tool.execute!({ text: 'fast' }, { abortSignal: signal })).toEqual([
		{ id: 'a', text: 'fast' },
	])
})

test('invalid budgets and cancelled calls fail before search, and search failures stay visible', async () => {
	let error = new Error('unavailable')
	let options = {
		...toolInfo,
		search: async () => {
			throw error
		},
		passage: () => ({ id: 'a', text: 'answer' }),
	}

	expect(() => createYDBSearchTool({ ...options, maxQueryLength: 0 })).toThrow(/maxQueryLength/)

	let tool = createYDBSearchTool(options)
	await expect(
		tool.execute!({ text: 'query' }, { abortSignal: AbortSignal.abort() })
	).rejects.toMatchObject({ name: 'AbortError' })

	await expect(tool.execute!({ text: 'query' })).rejects.toBe(error)
})

test('Mastra delegates full-text and hybrid requests without owning the SQL pool', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})

	let tables = mockTables(server, undefined, ['documentId', 'chunkIndex'])
	tables.set(
		'/local/articles',
		create(DescribeTableResultSchema, {
			primaryKey: ['language', 'articleId'],
			columns: [
				{ name: 'language', type: new Utf8Type().encode() },
				{ name: 'articleId', type: new Uint64Type().encode() },
				{ name: 'body', type: new Utf8Type().encode() },
				{ name: 'embedding', type: new BytesType().encode() },
			],
		})
	)

	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	await using manuals = new DocumentStore(sql, { table: 'manuals' })

	await using articles = new SearchCollection(sql, {
		table: 'articles',
		primaryKey: ['language', 'articleId'],
		fields: {
			language: new Utf8Type(),
			articleId: new Uint64Type(),
			body: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
		indexes: {
			lexical: { kind: 'fulltext', field: 'body', prefix: ['language'] },
			semantic: {
				kind: 'vector',
				field: 'embedding',
				prefix: ['language'],
				similarity: 'cosine',
			},
		},
	})

	let bm25 = createYDBSearchTool({
		...toolInfo,
		search: (text, operation) => manuals.search({ text, limit: 3 }, operation),
		passage: ({ id, text }) => ({ id, text }),
	})

	let hybrid = createYDBSearchTool({
		id: 'articles',
		description: 'Search related articles',
		search: (text, operation) =>
			articles.hybrid(
				{ text, vector: [1, 0], prefix: { language: 'en' }, fields: ['body'], limit: 5 },
				operation
			),
		passage: ({ key, fields }) => ({ id: String(key.articleId), text: fields.body }),
	})

	expect(await bm25.execute!({ text: 'setup' }, { abortSignal: signal })).toEqual([])
	expect(await hybrid.execute!({ text: 'setup' }, { abortSignal: signal })).toEqual([])

	expect(server.executions[0]?.query.value).toMatchObject({
		text: expect.stringContaining('FulltextScore('),
	})
	expect(server.executions[1]?.query.value).toMatchObject({
		text: expect.stringContaining('HybridRank('),
	})

	expect(server.executions[1]?.sessionId).toBe(server.executions[0]?.sessionId)
})
