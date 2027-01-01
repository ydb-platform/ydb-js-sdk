import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import type { IExecuteFunctions, ISupplyDataFunctions } from 'n8n-workflow'
import { expect, inject, test, vi } from 'vitest'

import { YdbDocumentStore } from '../src/YdbDocumentStore.node.ts'
import { YdbSearch } from '../src/YdbSearch.node.ts'
import { supplySearch } from '../src/search.ts'
import { YdbVectorStore } from '../src/YdbVectorStore.node.ts'

type Fields = Record<string, unknown>

function fixture(signal: AbortSignal) {
	let connectionString = inject('connectionString')
	let table = 'n8n_search_' + randomUUID().replaceAll('-', '')

	let encode = (s: string) =>
		s === 'Install' ? [0, 1] : s === 'Recover from backup' ? [1, 0.2] : [1, 0]
	let model = {
		embedDocuments: vi.fn(async (texts: string[]) => texts.map(encode)),
		embedQuery: vi.fn(async (text: string) => encode(text)),
	}

	let defaults: Fields = {
		table,
		source: 'vectorStore',
		searchMode: 'knn',
		query: 'backup',
		model: 'fake-v1',
		dimensions: 2,
		topK: 1,
		toolName: 'manuals',
		toolDescription: 'Search manuals',
	}

	function context(params: Fields, items: Fields[] = [{}]) {
		return {
			getNodeParameter: (name: string, i: number, fallback: unknown) =>
				items[i]?.[name] ?? params[name] ?? defaults[name] ?? fallback,
			getCredentials: async () => ({ connectionString, auth: 'anonymous' }),
			getExecutionCancelSignal: () => signal,
			getInputData: () => items.map((json) => ({ json })),
			getInputConnectionData: async (port: string) => {
				if (port === 'ai_embedding') {
					return model
				}

				if (port === 'ai_document') {
					return {
						processItem: async () => [
							{ pageContent: 'Install', metadata: {} },
							{ pageContent: 'Restore', metadata: {} },
						],
					}
				}

				throw Error('Unexpected input')
			},
		} as unknown as IExecuteFunctions & ISupplyDataFunctions
	}

	let vectors = new YdbVectorStore()
	let documents = new YdbDocumentStore()
	let search = new YdbSearch()

	return {
		table,
		model,
		context,
		vector: (mode: string, items?: Fields[], options: Fields = {}) =>
			vectors.execute.call(context({ mode, ...options }, items)),
		doc: async (mode: string, params: Fields = {}) =>
			(await documents.execute.call(context({ mode, ...params })))[0]![0]?.json,
		lookup: async (params: Fields = {}) =>
			(await search.execute.call(context({ mode: 'load', ...params })))[0]!.map(
				(item) => item.json
			),
		connect: (mode: string, params: Fields = {}) =>
			search.supplyData.call(context({ mode, ...params })),
		async [Symbol.asyncDispose]() {
			using driver = new Driver(connectionString)
			await using sql = query(driver)

			await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(
				AbortSignal.timeout(10000)
			)
		},
	}
}

test('Retriever closes each lookup signal without cancelling the workflow or caller', async ({
	signal,
}) => {
	let ctx = fixture(signal).context({ mode: 'retriever' })
	let caller = new AbortController()
	let lookups: AbortSignal[] = []

	let reader = supplySearch(ctx, async (_ctx, _client, text, _index, lookup) => {
		lookup.throwIfAborted()
		lookups.push(lookup)

		if (text === 'fail') {
			throw new Error('Lookup failed')
		}

		return []
	}).response as { invoke(text: string, options: { signal: AbortSignal }): Promise<unknown> }

	let options = { signal: caller.signal }

	await expect(reader.invoke('ok', options)).resolves.toEqual([])
	await expect(reader.invoke('fail', options)).rejects.toThrow('Lookup failed')

	expect(lookups.map((lookup) => lookup.aborted)).toEqual([true, true])
	expect(signal.aborted).toBe(false)
	expect(caller.signal.aborted).toBe(false)
})

let rows = [
	{ id: 'one', text: 'Restore', metadata: { source: 'guide' } },
	{ id: 'two', text: 'Install', metadata: { source: 'manual' } },
	{ id: 'three', text: 'Recover from backup', metadata: { source: 'manual' } },
]

test('Vector Store upserts stable IDs and feeds a direct Retriever and read-only search tool', async ({
	signal,
}) => {
	await using f = fixture(signal)

	await f.vector('insert', rows)
	await f.vector('insert', [rows[0]!])

	expect(await f.vector('load')).toMatchObject([
		[{ json: { id: 'one' }, pairedItem: { item: 0 } }],
	])
	expect(await f.lookup({ topK: 4 })).toHaveLength(3)

	let reader = (await f.connect('retriever', { filter: { source: 'manual' } })).response as {
		invoke(text: string): Promise<unknown>
	}

	expect(await reader.invoke('backup')).toMatchObject([{ id: 'three' }])

	let tool = (await f.connect('retrieve-as-tool')).response as {
		invoke(text: string): Promise<string>
	}

	expect(JSON.parse(await tool.invoke('Install'))).toMatchObject([{ id: 'two' }])

	await f.vector('delete', [{ id: 'one' }])
	expect(await f.lookup()).toMatchObject([{ id: 'three' }])

	f.model.embedQuery.mockClear()

	await expect(f.lookup({ filter: { source: 'manual' }, searchMode: 'ann' })).rejects.toThrow(
		/filter/i
	)
	expect(f.model.embedQuery).not.toHaveBeenCalled()
})

test('Vector Store pairs loaded chunks to their source and closes supplied stores', async ({
	signal,
}) => {
	await using f = fixture(signal)

	let result = await f.vector('insert', [{ id: 'guide' }], { loader: true })

	expect(result[0]!.map((item) => item.json.id)).toEqual(['["guide",0]', '["guide",1]'])

	let data = await new YdbVectorStore().supplyData.call(f.context({ mode: 'retrieve' }))
	let store = data.response as {
		asRetriever(limit: number): { invoke(text: string): Promise<unknown> }
	}

	let reader = store.asRetriever(1)

	try {
		expect(await reader.invoke('Install')).toMatchObject([{ pageContent: 'Install' }])
	} finally {
		await data.closeFunction!()
	}

	await expect(reader.invoke('Install')).rejects.toThrow(/closed/)
})

let hybrid = process.env.YDB_SEARCH_HYBRID === '1'

test.runIf(hybrid)(
	'Search reuses vector store indexes and supports BM25 without an embedding request',
	async ({ signal }) => {
		await using f = fixture(signal)

		await f.vector('insert', rows)
		await f.vector('fulltext')

		expect(await f.lookup({ searchMode: 'fulltext' })).toMatchObject([{ id: 'three' }])
		expect(f.model.embedQuery).not.toHaveBeenCalled()

		await f.vector('index')

		expect(await f.lookup({ searchMode: 'ann' })).toHaveLength(1)
		expect(await f.lookup({ searchMode: 'hybrid', topK: 2 })).toMatchObject([
			{ id: 'three' },
			{},
		])
	}
)

test.runIf(hybrid)(
	'Document Store returns versioned neighbors and removes old passages on replacement',
	async ({ signal }) => {
		await using f = fixture(signal)
		let id = 'manual'

		await f.doc('create')

		let input = { id, content: 'chunks', chunks: ['Create', 'Recover from backup', 'Archive'] }
		await f.doc('upsert', input)

		expect(await f.doc('upsert', input)).toMatchObject({ changed: false })

		let request = { source: 'documents', searchMode: 'fulltext' }
		let [hit] = await f.lookup(request)
		let { version, chunkIndex } = hit!.metadata as Fields
		let read = { id, version, around: chunkIndex, before: 1, after: 1 }

		expect(await f.doc('context', read)).toMatchObject({
			chunks: [{ text: 'Create' }, { text: 'Recover from backup' }, { text: 'Archive' }],
		})

		await f.doc('upsert', { id, text: 'New backup', expectedVersion: version })

		await expect(f.doc('context', read)).rejects.toThrow(/version changed/)
		expect(await f.lookup({ ...request, query: 'Archive' })).toEqual([])
		expect(f.model.embedQuery).not.toHaveBeenCalled()

		expect(await f.doc('delete', { id })).toEqual({ id, deleted: true })
		expect(await f.doc('get', { id })).toBeUndefined()
	}
)

test('Mapped table accepts a prepared query vector and projects text and metadata', async ({
	signal,
}) => {
	await using f = fixture(signal)

	await f.vector('insert', rows)

	let r = await f.lookup({
		source: 'table',
		keyColumn: 'id',
		keyType: 'Utf8',
		textColumn: 'document',
		vectorColumn: 'embedding',
		metadataColumn: 'metadata',
		prepared: true,
		vector: [0, 1],
	})

	expect(r).toMatchObject([
		{ id: 'two', pageContent: 'Install', metadata: { source: 'manual', score: 1 } },
	])
	expect(f.model.embedQuery).not.toHaveBeenCalled()
})
