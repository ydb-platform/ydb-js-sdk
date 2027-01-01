import { afterAll, expect, onTestFinished, test, vi } from 'vitest'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { SearchCollection } from '@ydbjs/search'
import { type Value, fromJs, fromYdb, toJs } from '@ydbjs/value'
import { List } from '@ydbjs/value/list'
import { Json, Utf8 } from '@ydbjs/value/primitive'
import type { Struct } from '@ydbjs/value/struct'
import { Float32Vector } from '@ydbjs/value/vector'
import { abortable } from '@ydbjs/abortable'
import { Driver, DriverCSProtocolError, kRegisterLibrary } from '@ydbjs/core'
import { YDBDebugLogger } from '@ydbjs/debug'
import {
	type OperationOptions,
	QueryClient,
	type QueryExecutor,
	type QueryParameters,
} from '@ydbjs/query'
import { RunnableLambda, RunnableSequence } from '@langchain/core/runnables'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'

import { TableLayout } from '../../../packages/search/src/storage.ts'
import { mockTables } from '../../../packages/search/src/table.fixtures.ts'
import { startClientServer, statusPart } from '../../../packages/query/src/client.fixtures.ts'
import { YDBVectorStoreConfigError, YDBVectorStoreError } from './errors.ts'
import { YDBSearchStrategy, YDBVectorStore, type YDBVectorStoreConfig } from './vectorstore.ts'

let driver = new Driver('grpc://localhost:1/local', { 'ydb.sdk.enable_discovery': false })
afterAll(() => driver.close())

let embeddings: EmbeddingsInterface = {
	embedDocuments: async (docs) => docs.map(() => [1, 0, 0, 0]),
	embedQuery: async () => [1, 0, 0, 0],
}

// ── constructor validation ────────────────────────────────────────────────

test('throws YDBVectorStoreConfigError for an empty connectionString', () => {
	expect(() => new YDBVectorStore(embeddings, { connectionString: '' })).toThrow(
		YDBVectorStoreConfigError
	)
})

test('a malformed endpoint preserves the driver error type', () => {
	expect(
		() => new YDBVectorStore(embeddings, { connectionString: 'ftp://localhost/db' })
	).toThrow(DriverCSProtocolError)
})

test('requires a connection source', () => {
	expect(() => {
		// @ts-expect-error — exercising the runtime guard for the union shape.
		return new YDBVectorStore(embeddings, {})
	}).toThrow(/exactly one.*sql/)
})

test('treats { driver, connectionString: undefined } as the driver branch', async () => {
	// @ts-expect-error — partial union shape that the runtime should handle.
	await using store = new YDBVectorStore(embeddings, { driver, connectionString: undefined })

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test.each(['BogusStrategy', 'constructor', '__proto__'])('rejects strategy %s', (strategy) => {
	expect(() => {
		return new YDBVectorStore(embeddings, {
			driver,
			// @ts-expect-error — exercising the runtime guard against TS-bypass.
			strategy,
		})
	}).toThrow(/Unknown search strategy/)
})

test.each([
	['batchSize', 0],
	['batchSize', -1],
	['batchSize', 1.5],
])('throws YDBVectorStoreConfigError for non-positive-integer %s = %s', (field, value) => {
	let make = () => new YDBVectorStore(embeddings, { driver, [field]: value })

	expect(make).toThrow(YDBVectorStoreConfigError)
	expect(make).toThrow(new RegExp(`${field} must be a positive integer`))
})

test.each([
	['indexVectorDimension', 0],
	['indexVectorDimension', -1],
	['indexVectorDimension', 1.5],
	['indexConfigLevels', 0],
	['indexConfigLevels', -1],
	['indexConfigLevels', 1.5],
	['indexConfigClusters', 0],
	['indexConfigClusters', -1],
	['indexConfigClusters', 1.5],
	['indexTreeSearchTopSize', 0],
	['indexTreeSearchTopSize', -1],
	['indexTreeSearchTopSize', 1.5],
])(
	'throws YDBVectorStoreConfigError when indexEnabled with non-positive-integer %s = %s',
	(field, value) => {
		let config = {
			driver,
			indexEnabled: true,
			indexVectorDimension: 1536,
			[field]: value,
		} as unknown as YDBVectorStoreConfig
		let make = () => new YDBVectorStore(embeddings, config)

		expect(make).toThrow(YDBVectorStoreConfigError)
		expect(make).toThrow(new RegExp(`${field} must be a positive integer`))
	}
)

test('YDBVectorStoreConfigError extends YDBVectorStoreError', () => {
	expect(new YDBVectorStoreConfigError('x')).toBeInstanceOf(YDBVectorStoreError)
})

test('accepts a valid index-enabled config', async () => {
	await using store = new YDBVectorStore(embeddings, {
		driver,
		indexEnabled: true,
		indexVectorDimension: 1536,
		indexConfigLevels: 3,
		indexConfigClusters: 256,
		indexTreeSearchTopSize: 4,
		batchSize: 100,
	})

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test('accepts a minimal config without index', async () => {
	await using store = new YDBVectorStore(embeddings, { driver })

	expect(store).toBeInstanceOf(YDBVectorStore)
})

// ── static helpers ────────────────────────────────────────────────────────

test('fromExistingTable accepts a config with table name', async () => {
	await using store = YDBVectorStore.fromExistingTable(embeddings, {
		driver,
		table: 'existing_table',
	})

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test('rejects conflicting connection sources', async () => {
	await using queryClient = new QueryClient(driver)

	expect(() => {
		// @ts-expect-error — JavaScript callers can supply both sources.
		return new YDBVectorStore(embeddings, { queryClient, driver })
	}).toThrow(/exactly one/)
})

test('invalid options fail before the store registers with the driver', () => {
	using register = vi.spyOn(driver, kRegisterLibrary)

	expect(() => {
		return new YDBVectorStore(embeddings, { driver, batchSize: 0 })
	}).toThrow(YDBVectorStoreConfigError)
	expect(register).not.toHaveBeenCalled()
})

test('retries send the original IDs, embeddings and filters after caller mutations', async ({
	signal,
}) => {
	let vector = [1, 2]
	let filter = { source: 'docs' }
	let doc = { pageContent: 'document', metadata: { origin: 'first' } }
	let ids: string[] = []
	let attempts = 0

	// Change the caller's inputs after each first request has crossed the gRPC boundary.
	using server = await startClientServer({
		async *executeQuery() {
			switch (++attempts) {
				case 1:
					doc.pageContent = 'changed'
					doc.metadata.origin = 'changed'
					break
				case 3:
					vector[0] = 3
					filter.source = 'changed'
					break
				case 5:
					ids[0] = 'changed'
					break
			}

			yield statusPart(attempts % 2 ? Status.ABORTED : Status.SUCCESS)
		},
	})

	mockTables(server)
	await using client = new QueryClient(server.driver)
	using retries = vi.spyOn(client, 'retrySession')
	let embedDocuments = vi.fn(async () => [vector])
	let embedQuery = vi.fn(async () => vector)

	await using store = YDBVectorStore.fromExistingTable(
		{ embedDocuments, embedQuery },
		{ queryClient: client, table: 'vectors' }
	)

	ids = await store.addDocuments([doc], { signal })
	let original = ids[0]!

	await store.similaritySearch('query', 2, filter)
	await store.delete({ ids, signal })

	expect(server.executions).toHaveLength(6)

	for (let i of [0, 2, 4]) {
		let first = server.executions[i]!
		let replay = server.executions[i + 1]!

		expect(replay.query).toEqual(first.query)
		expect(replay.parameters).toEqual(first.parameters)
	}

	let rows = server.executions[0]!.parameters.$p0!
	let batch = toJs(fromYdb(rows.value!, rows.type!)) as { embedding: Uint8Array }[]
	let packed = [...new Float32Vector([1, 2]).value]

	expect(batch).toMatchObject([
		{ id: original, document: 'document', metadata: { origin: 'first' } },
	])
	expect([...batch[0]!.embedding]).toEqual(packed)

	let values = Object.values(server.executions[2]!.parameters).map((item) => item.value!.value)
	let coordinates = values.filter((value) => value.case === 'bytesValue')

	expect(coordinates).toHaveLength(1)
	expect([...coordinates[0]!.value]).toEqual(packed)
	expect(values.map((value) => value.value)).toEqual(expect.arrayContaining(['docs', 2n]))

	let deletion = server.executions[4]!.parameters.$p0!
	expect(toJs(fromYdb(deletion.value!, deletion.type!))).toEqual([original])

	let operations = retries.mock.calls.map(([options]) => options)
	expect(operations.filter((options) => !options.idempotent)).toHaveLength(2)
	expect(operations.every((options) => options.signal instanceof AbortSignal)).toBe(true)
	expect(operations.at(-2)?.idempotent).toBe(true)
	expect(embedQuery).toHaveBeenCalledOnce()
	expect(embedDocuments).toHaveBeenCalledOnce()
})

test.for(['owned', 'borrowed'])(
	'fromDocuments releases only owned resources on failure (%s)',
	async (mode) => {
		using closePool = vi.spyOn(QueryClient.prototype, 'close')
		using borrowed = new Driver('grpc://localhost:1/local', {
			'ydb.sdk.enable_discovery': false,
		})
		using closeDriver = vi.spyOn(Driver.prototype, 'close')
		let config: YDBVectorStoreConfig =
			mode === 'borrowed'
				? { driver: borrowed }
				: {
						connectionString: 'grpc://localhost:1/local',
						driverOptions: { 'ydb.sdk.enable_discovery': false },
					}
		let failure = new Error('embedding not available')
		await expect(
			YDBVectorStore.fromDocuments(
				[{ pageContent: 'one', metadata: {} }],
				{
					...embeddings,
					embedDocuments: async () => {
						throw failure
					},
				},
				config
			)
		).rejects.toBe(failure)
		expect(closePool).toHaveBeenCalledTimes(1)
		expect(closeDriver).toHaveBeenCalledTimes(mode === 'owned' ? 1 : 0)
	}
)

test('a cleanup failure does not replace the original population error', async () => {
	using diagnostics = vi.spyOn(YDBDebugLogger.prototype, 'log')
	let populateFailure = new Error('embedding not available')
	let closeFailure = new Error('session disposal failed')
	let close = QueryClient.prototype.close
	using closePool = vi.spyOn(QueryClient.prototype, 'close').mockImplementation(async function (
		this: QueryClient
	) {
		await close.call(this)
		throw closeFailure
	})
	using closeDriver = vi.spyOn(Driver.prototype, 'close')
	let result = YDBVectorStore.fromTexts(
		['one'],
		{},
		{
			...embeddings,
			embedDocuments: async () => {
				throw populateFailure
			},
		},
		{
			connectionString: 'grpc://localhost:1/local',
			driverOptions: { 'ydb.sdk.enable_discovery': false },
		}
	)
	await expect(result).rejects.toBe(populateFailure)
	expect(diagnostics).toHaveBeenCalledWith(
		'Failed to dispose resources after vector store population failed'
	)
	expect(closePool).toHaveBeenCalledTimes(1)
	expect(closeDriver).toHaveBeenCalledTimes(1)
})

test.each(Object.values(YDBSearchStrategy))('constructs the %s strategy', async (strategy) => {
	await using store = new YDBVectorStore(embeddings, { driver, strategy })
	expect(store).toBeInstanceOf(YDBVectorStore)
})

function documentBatch(parameters?: QueryParameters) {
	let rows = Object.values(parameters ?? {}).find((item) => item instanceof List)
	if (!(rows instanceof List)) {
		throw new TypeError('Expected a typed batch of documents')
	}

	return rows as List<Struct>
}

function batchIds(parameters?: QueryParameters) {
	return documentBatch(parameters).items.map((row) => {
		return toJs(row.items[row.type.names.indexOf('id')]!)
	})
}

// Control session admission and responses while exercising real Search requests.
function fakeClient(values: Value[][] = []) {
	let execute = vi.fn(async (_query: string, _parameters?: QueryParameters) => {
		return { resultSets: [{ rows: values }] }
	})

	let session = {
		execute,
		async *stream(
			query: string,
			parameters: QueryParameters,
			options: { rowMode: string; raw?: boolean }
		) {
			expect(options.rowMode).toBe('array')
			let result = await execute(query, parameters)

			for (let { rows } of result.resultSets) {
				let columns =
					rows[0]?.map((value, i) => ({ name: 'c' + i, type: value.type.encode() })) ?? []
				let decode = (value: Value) => (options.raw ? value.encode() : toJs(value))

				yield { columns, rows: rows.map((row) => row.map(decode)) }
			}
		},
	} as unknown as QueryExecutor

	let retrySession = vi.fn(
		async (
			_options: OperationOptions,
			callback: (session: QueryExecutor) => Promise<unknown>
		) => {
			return callback(session)
		}
	)

	let client = Object.assign(new QueryClient(driver), { retrySession })
	onTestFinished(() => client.destroy())
	let close = vi.spyOn(client, 'close')

	// Hold the schema operation independently of the DML sent to the fake session.
	let create = vi.spyOn(SearchCollection.prototype, 'create').mockResolvedValue()
	let validate = vi.spyOn(TableLayout.prototype, 'check').mockResolvedValue(true)
	let key = vi.spyOn(TableLayout.prototype, 'checkKey').mockResolvedValue()
	onTestFinished(() => {
		create.mockRestore()
		validate.mockRestore()
		key.mockRestore()
	})

	return { client, execute, retrySession, close, session, create, validate }
}

test.each(['addDocuments', 'addVectors'] as const)(
	'%s gives options.ids precedence over document IDs',
	async (method) => {
		let { client, execute } = fakeClient()
		await using store = new YDBVectorStore(embeddings, { queryClient: client })
		let documents = [{ id: 'document-id', pageContent: 'one', metadata: {} }]
		let ids =
			method === 'addDocuments'
				? await store.addDocuments(documents, { ids: ['option-id'] })
				: await store.addVectors([[1, 2]], documents, { ids: ['option-id'] })

		expect(ids).toEqual(['option-id'])
		expect(batchIds(execute.mock.calls.at(-1)![1])).toEqual(['option-id'])
	}
)

test.each([[], ['one', 'two'], [''], [1], 'one'])(
	'rejects invalid ids %j before embedding or schema setup',
	async (ids) => {
		let { client, execute } = fakeClient()
		let embedDocuments = vi.fn(embeddings.embedDocuments)
		await using store = new YDBVectorStore(
			{ ...embeddings, embedDocuments },
			{
				queryClient: client,
			}
		)
		let documents = [{ pageContent: 'one', metadata: {} }]
		let options = { ids: ids as string[] }

		await expect(store.addDocuments(documents, options)).rejects.toThrow(/ids/)
		await expect(store.addVectors([[1, 2]], documents, options)).rejects.toThrow(/ids/)
		expect(embedDocuments).not.toHaveBeenCalled()
		expect(execute).not.toHaveBeenCalled()
	}
)

test.each(['false', 1, null])(
	'rejects non-boolean deleteAll %j before schema setup',
	async (deleteAll) => {
		let { client, execute } = fakeClient()
		await using store = new YDBVectorStore(embeddings, {
			queryClient: client,
		})

		// @ts-expect-error JavaScript callers can pass non-boolean values.
		await expect(store.delete({ deleteAll })).rejects.toThrow(/deleteAll must be a boolean/)
		expect(execute).not.toHaveBeenCalled()
	}
)

test('fromTexts requires one metadata entry per text when given an array', async () => {
	let { client, create } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	let fromTexts = (metadata: object[]) =>
		YDBVectorStore.fromTexts(
			['a', 'b'],
			metadata,
			{ ...embeddings, embedDocuments },
			{ queryClient: client }
		)

	await expect(fromTexts([{}])).rejects.toThrow(/metadatas.length/)
	await expect(fromTexts([{}, {}, {}])).rejects.toThrow(/metadatas.length/)

	expect(embedDocuments).not.toHaveBeenCalled()
	expect(create).not.toHaveBeenCalled()
})

test('duplicate IDs across batches fail before the first embedding or write', async () => {
	let { client, create, execute } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedDocuments },
		{ queryClient: client, batchSize: 1 }
	)
	let docs = ['first', 'second'].map((pageContent) => ({ id: 'same', pageContent, metadata: {} }))

	await expect(store.addDocuments(docs)).rejects.toThrow(/Duplicate/)
	await expect(
		store.addVectors(
			[
				[1, 0],
				[0, 1],
			],
			docs,
			{ ids: ['a', 'a'] }
		)
	).rejects.toThrow(/Duplicate/)

	expect(embedDocuments).not.toHaveBeenCalled()
	expect(create).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('invalid cluster counts fail before requesting embeddings or creating a table', async () => {
	let { client, create } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedDocuments },
		{ queryClient: client, indexEnabled: true, indexVectorDimension: 4, indexConfigClusters: 1 }
	)

	await expect(store.addDocuments([{ pageContent: 'guide', metadata: {} }])).rejects.toThrow(
		/cluster/i
	)

	expect(embedDocuments).not.toHaveBeenCalled()
	expect(create).not.toHaveBeenCalled()
})

test('blank queries fail before embedding in direct and retriever searches', async () => {
	let { client, execute } = fakeClient()
	let embedQuery = vi.fn(embeddings.embedQuery)
	await using store = new YDBVectorStore({ ...embeddings, embedQuery }, { queryClient: client })

	await expect(store.similaritySearch('   ')).rejects.toThrow(/query/)
	await expect(store.maxMarginalRelevanceSearch('', { k: 1 })).rejects.toThrow(/query/)
	await expect(store.asRetriever().invoke('   ')).rejects.toThrow(/query/)
	await expect(store.asRetriever({ searchType: 'mmr' }).invoke('   ')).rejects.toThrow(/query/)

	expect(embedQuery).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('rejects invalid document and delete IDs before schema setup', async () => {
	let { client, execute } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedDocuments },
		{ queryClient: client }
	)
	await expect(
		store.addDocuments([{ id: '', pageContent: 'one', metadata: {} }])
	).rejects.toThrow(/ids/)
	await expect(store.delete({ ids: [7 as unknown as string], deleteAll: true })).rejects.toThrow(
		/ids/
	)
	expect(embedDocuments).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('rejects mixed dimensions before schema setup and indexed dimension mismatch before search', async () => {
	let { client, execute } = fakeClient()
	await using store = new YDBVectorStore(embeddings, {
		queryClient: client,
	})
	await expect(
		store.addVectors(
			[[1, 2], [1]],
			[
				{ pageContent: 'one', metadata: {} },
				{ pageContent: 'two', metadata: {} },
			]
		)
	).rejects.toThrow(/dimensions/)

	await using indexed = new YDBVectorStore(embeddings, {
		queryClient: client,
		indexEnabled: true,
		indexVectorDimension: 3,
	})
	await expect(
		indexed.addVectors([[1, 2]], [{ pageContent: 'one', metadata: {} }])
	).rejects.toThrow(/3 dimensions/)
	await expect(indexed.similaritySearchVectorWithScore([1, 2], 1)).rejects.toThrow(/3 dimensions/)
	expect(execute).not.toHaveBeenCalled()
})

test.each([null, Number.NaN, Number.POSITIVE_INFINITY, '0.5'])(
	'rejects invalid score %s without numeric coercion',
	async (score) => {
		let { client } = fakeClient([
			[new Utf8('one'), fromJs(score), new Utf8('one'), new Json('{}')],
		])
		await using store = YDBVectorStore.fromExistingTable(embeddings, {
			queryClient: client,
			table: 'vectors',
		})
		await expect(store.similaritySearchVectorWithScore([1, 2], 1)).rejects.toThrow(
			/invalid score/
		)
	}
)

test('zero-result searches skip embedding and schema setup', async () => {
	let { client, execute } = fakeClient()
	let embedQuery = vi.fn(embeddings.embedQuery)
	await using store = new YDBVectorStore({ ...embeddings, embedQuery }, { queryClient: client })
	expect(await store.similaritySearch('one', 0)).toEqual([])
	expect(await store.similaritySearchWithScore('one', 0)).toEqual([])
	expect(await store.similaritySearchVectorWithScore([], 0)).toEqual([])
	expect(embedQuery).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('embeds and commits one batch before requesting the next batch', async () => {
	let { client, execute, retrySession } = fakeClient()
	let events: string[] = []

	let embedDocuments = vi.fn(async (documents: string[]) => {
		events.push(`embed:${documents.join(',')}`)
		return documents.map(() => {
			return [1, 2]
		})
	})

	execute.mockImplementation(async (_query, parameters) => {
		events.push(`write:${batchIds(parameters).join(',')}`)

		return { resultSets: [{ rows: [] }] }
	})

	await using store = YDBVectorStore.fromExistingTable(
		{ ...embeddings, embedDocuments },
		{
			queryClient: client,
			table: 'vectors',
			batchSize: 2,
		}
	)

	let ids = await store.addDocuments(
		['a', 'b', 'c'].map((id) => {
			return { id, pageContent: id, metadata: {} }
		})
	)

	expect(ids).toEqual(['a', 'b', 'c'])
	expect(events).toEqual(['embed:a,b', 'write:a,b', 'embed:c', 'write:c'])
	expect(retrySession).toHaveBeenCalledTimes(2)
})

test('close drains an active operation without closing a borrowed client', async () => {
	let { client, execute, close } = fakeClient()
	let embedding = Promise.withResolvers<number[][]>()
	let embedDocuments = vi.fn(() => {
		return embedding.promise
	})
	let store = new YDBVectorStore({ ...embeddings, embedDocuments }, { queryClient: client })
	let writing = store.addDocuments([{ id: 'one', pageContent: 'one', metadata: {} }])
	let closed = false
	let closing = store.close().then(() => {
		closed = true
		return undefined
	})
	await Promise.resolve()
	expect(closed).toBe(false)
	await expect(store.addDocuments([])).rejects.toThrow(/closed/)
	embedding.resolve([[1, 2]])
	await writing
	await closing
	expect(execute).toHaveBeenCalledOnce()
	expect(close).not.toHaveBeenCalled()
})

test('abort stops waiting for embeddings and close does not wait for the provider', async () => {
	let { client, execute } = fakeClient()
	let embedding = Promise.withResolvers<number[][]>()
	let controller = new AbortController()
	let error = new Error('cancelled embedding')
	let started = Promise.withResolvers<void>()
	let store = new YDBVectorStore(
		{
			...embeddings,
			embedDocuments: () => {
				started.resolve()
				return embedding.promise
			},
		},
		{ queryClient: client }
	)
	let writing = store.addDocuments([{ pageContent: 'one', metadata: {} }], {
		signal: controller.signal,
	})
	await started.promise
	controller.abort(error)
	await expect(writing).rejects.toBe(error)
	await store.close()
	embedding.resolve([[1, 2]])
	await embedding.promise
	expect(execute).not.toHaveBeenCalled()
})

test('retriever invocations propagate cancellation and isolate concurrent calls', async () => {
	let { client, execute } = fakeClient()
	let first = Promise.withResolvers<number[]>()
	let second = Promise.withResolvers<number[]>()
	let started = Promise.withResolvers<void>()
	let embedQuery = vi.fn((query: string) => {
		if (embedQuery.mock.calls.length === 2) {
			started.resolve()
		}
		return query === 'first' ? first.promise : second.promise
	})
	await using store = YDBVectorStore.fromExistingTable(
		{ ...embeddings, embedQuery },
		{ queryClient: client, table: 'vectors' }
	)
	let retriever = store.asRetriever({ k: 1 })
	let controller = new AbortController()
	let cancelled = retriever.invoke('first', { signal: controller.signal })
	let completed = retriever.invoke('second')
	await started.promise
	let reason = new Error('cancel first retriever')
	controller.abort(reason)
	await expect(cancelled).rejects.toBe(reason)
	second.resolve([1, 2])
	expect(await completed).toEqual([])
	first.resolve([3, 4])
	await first.promise
	expect(execute).toHaveBeenCalledOnce()
})

test('non-finite search coordinates fail before schema setup', async () => {
	let { client, execute } = fakeClient()
	await using store = new YDBVectorStore(embeddings, {
		queryClient: client,
	})
	await expect(
		store.addVectors([[1, Number.NaN]], [{ pageContent: 'one', metadata: {} }])
	).rejects.toThrow(/coordinate 1 must be finite/)
	await expect(store.similaritySearchVectorWithScore([1, Infinity], 1)).rejects.toThrow(
		/coordinate 1 must be finite/
	)
	expect(execute).not.toHaveBeenCalled()
})

test.each([1, 2])('the caller can cancel batch %s before the next write', async (batch) => {
	let { client, retrySession, session, execute } = fakeClient()
	let controller = new AbortController()
	let started = Promise.withResolvers<AbortSignal>()
	let writing = Promise.withResolvers<void>()

	retrySession.mockImplementation(async ({ signal }, callback) => {
		if (retrySession.mock.calls.length === batch) {
			started.resolve(signal!)
			await abortable(signal, writing.promise)
		}

		return callback(session)
	})

	await using store = YDBVectorStore.fromExistingTable(embeddings, {
		queryClient: client,
		table: 'vectors',
		batchSize: 1,
	})

	let docs = ['one', 'two', 'three'].map((pageContent) => ({ pageContent, metadata: {} }))
	let operation = store.addDocuments(docs, { signal: controller.signal })
	let signal = await started.promise

	try {
		expect(signal.aborted).toBe(false)

		let reason = new Error('cancel ingestion')
		controller.abort(reason)

		expect(signal.reason).toBe(reason)
		await expect(operation).rejects.toBe(reason)
		expect(retrySession).toHaveBeenCalledTimes(batch)
		expect(execute).toHaveBeenCalledTimes(batch - 1)
	} finally {
		writing.resolve()
	}
})

test('write batches preserve query errors after initialization', async () => {
	let { client, create, retrySession } = fakeClient()
	await using store = new YDBVectorStore(embeddings, { queryClient: client, batchSize: 1 })

	await store.addDocuments([
		{ pageContent: 'one', metadata: {} },
		{ pageContent: 'two', metadata: {} },
	])

	let signals = retrySession.mock.calls.map(([options]) => options.signal)
	expect(signals).toHaveLength(2)
	expect(create).toHaveBeenCalledOnce()
	expect(create.mock.calls[0]![1]).not.toBe(signals[0])

	await expect(store.similaritySearchVectorWithScore([1, 2], 1)).rejects.toThrow(/4 dimensions/)
	expect(retrySession).toHaveBeenCalledTimes(2)

	let failure = new Error('original query failure')
	retrySession.mockRejectedValueOnce(failure)
	await expect(store.similaritySearchVectorWithScore([1, 0, 0, 0], 1)).rejects.toBe(failure)
})

test('cancelling one caller preserves shared initialization for another caller', async () => {
	let { client, execute, create } = fakeClient()
	let started = Promise.withResolvers<AbortSignal>()
	let initialized = Promise.withResolvers<void>()

	create.mockImplementationOnce(async (_settings, signal) => {
		started.resolve(signal!)
		await abortable(signal, initialized.promise)
	})

	await using store = new YDBVectorStore(embeddings, { queryClient: client })
	let firstController = new AbortController()
	let first = store.addVectors([[1, 2]], [{ id: 'first', pageContent: 'first', metadata: {} }], {
		signal: firstController.signal,
	})
	let second = store.addVectors([[1, 2]], [{ id: 'second', pageContent: 'second', metadata: {} }])
	let initializationSignal = await started.promise
	let reason = new Error('first caller cancelled')
	firstController.abort(reason)

	await expect(first).rejects.toBe(reason)
	expect(initializationSignal.aborted).toBe(false)
	initialized.resolve()
	expect(await second).toEqual(['second'])

	expect(create).toHaveBeenCalledOnce()
	expect(execute).toHaveBeenCalledOnce()
	expect(batchIds(execute.mock.calls[0]![1])).toEqual(['second'])
})

test('cancelling all initialization waiters stops setup and prevents later writes', async () => {
	let { client, execute, create } = fakeClient()
	let started = Promise.withResolvers<AbortSignal>()
	let initialized = Promise.withResolvers<void>()

	create.mockImplementation(async (_settings, signal) => {
		started.resolve(signal!)
		await abortable(signal, initialized.promise)
	})

	let store = new YDBVectorStore(embeddings, { queryClient: client })
	let firstController = new AbortController()
	let secondController = new AbortController()
	let documents = [{ pageContent: 'document', metadata: {} }]
	let first = store.addVectors([[1, 2]], documents, { signal: firstController.signal })
	let second = store.addVectors([[1, 2]], documents, { signal: secondController.signal })
	let initializationSignal = await started.promise
	let firstReason = new Error('first caller cancelled')
	let secondReason = new Error('second caller cancelled')
	firstController.abort(firstReason)

	await expect(first).rejects.toBe(firstReason)
	expect(initializationSignal.aborted).toBe(false)
	secondController.abort(secondReason)
	await expect(second).rejects.toBe(secondReason)
	expect(initializationSignal.aborted).toBe(true)
	await store.close()
	initialized.resolve()
	await initialized.promise
	expect(execute).not.toHaveBeenCalled()
})

test('a cancelled initialization cannot clear a replacement initialization', async () => {
	let { client, create } = fakeClient()
	let firstStarted = Promise.withResolvers<void>()
	let secondStarted = Promise.withResolvers<void>()
	let firstCleanup = Promise.withResolvers<void>()
	let secondInitialized = Promise.withResolvers<void>()
	let neverInitialized = Promise.withResolvers<void>()

	create
		.mockImplementationOnce(async (_settings, signal) => {
			firstStarted.resolve()

			try {
				await abortable(signal, neverInitialized.promise)
			} finally {
				await firstCleanup.promise
			}
		})
		.mockImplementationOnce(async () => {
			secondStarted.resolve()
			await secondInitialized.promise
		})

	await using store = new YDBVectorStore(embeddings, { queryClient: client })
	let controller = new AbortController()
	let documents = [{ pageContent: 'document', metadata: {} }]
	let first = store.addVectors([[1, 2]], documents, { signal: controller.signal })
	await firstStarted.promise
	let reason = new Error('cancel old initialization')
	controller.abort(reason)
	await expect(first).rejects.toBe(reason)

	let second = store.addVectors([[1, 2]], documents)
	await secondStarted.promise
	firstCleanup.resolve()
	await expect(create.mock.results[0]!.value).rejects.toBe(reason)
	let third = store.addVectors([[1, 2]], documents)
	await Promise.resolve()
	expect(create).toHaveBeenCalledTimes(2)
	secondInitialized.resolve()
	await Promise.all([second, third])
})

test('a cancelled DROP is not repeated by a later caller', async () => {
	let { client, execute, retrySession, session } = fakeClient()
	let started = Promise.withResolvers<void>()
	let neverConfirmed = Promise.withResolvers<void>()

	retrySession.mockImplementation(async (options, callback) => {
		await callback(session)
		started.resolve()
		return abortable(options.signal, neverConfirmed.promise)
	})

	await using store = new YDBVectorStore(embeddings, {
		queryClient: client,
	})
	let controller = new AbortController()
	let documents = [{ pageContent: 'document', metadata: {} }]
	let first = store.drop({ signal: controller.signal })
	await started.promise
	let reason = new Error('DROP outcome unknown')
	controller.abort(reason)
	await expect(first).rejects.toBe(reason)
	await expect(store.addVectors([[1, 2]], documents)).rejects.toBe(reason)
	expect(execute).toHaveBeenCalledOnce()
	expect(execute.mock.calls[0]![0]).toMatch(/^DROP TABLE/)
})

test('precomputed vectors accept typed-array views with their visible coordinates', async () => {
	let { client, execute } = fakeClient()
	await using store = YDBVectorStore.fromExistingTable(embeddings, {
		queryClient: client,
		table: 'vectors',
	})

	let backing = new Float32Array([99, 1.5, 2.5, 99])
	let vector = backing.subarray(1, 3)

	await store.addVectors([vector], [{ id: 'one', pageContent: 'one', metadata: {} }])
	await store.similaritySearchVectorWithScore(vector, 1)

	let batch = documentBatch(execute.mock.calls[0]![1])
	let row = batch.items[0]!
	let packed = row.items[row.type.names.indexOf('embedding')] as Float32Vector
	let query = Object.values(execute.mock.calls[1]![1]!).find(
		(value) => value instanceof Float32Vector
	)

	expect(packed).toBeInstanceOf(Float32Vector)
	expect(packed.toTypedArray()).toEqual(new Float32Array([1.5, 2.5]))
	expect(query?.toTypedArray()).toEqual(new Float32Array([1.5, 2.5]))
})

test('malformed JavaScript vectors fail before schema setup', async () => {
	let { client, execute } = fakeClient()
	await using store = new YDBVectorStore(embeddings, {
		queryClient: client,
	})
	let vector = null as unknown as ArrayLike<number>
	await expect(
		store.addVectors([vector], [{ pageContent: 'one', metadata: {} }])
	).rejects.toThrow(/array-like numeric length/)
	await expect(store.similaritySearchVectorWithScore(vector, 1)).rejects.toThrow(
		/array-like numeric length/
	)
	expect(execute).not.toHaveBeenCalled()
})

test('a closed query client rejects operations before embedding', async () => {
	await using client = new QueryClient(driver)
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	let embedQuery = vi.fn(embeddings.embedQuery)
	await using store = new YDBVectorStore({ embedDocuments, embedQuery }, { queryClient: client })
	await client.close()

	await expect(store.addDocuments([{ pageContent: 'one', metadata: {} }])).rejects.toThrow(
		/Query client is closed/
	)
	await expect(store.similaritySearch('one', 1)).rejects.toThrow(/Query client is closed/)
	expect(embedDocuments).not.toHaveBeenCalled()
	expect(embedQuery).not.toHaveBeenCalled()
})

test('destroying the query client cancels pending embeddings without later writes', async () => {
	using client = new QueryClient(driver)
	using retrySession = vi.spyOn(client, 'retrySession')
	let embedding = Promise.withResolvers<number[][]>()
	let started = Promise.withResolvers<void>()
	let store = new YDBVectorStore(
		{
			...embeddings,
			embedDocuments: () => {
				started.resolve()
				return embedding.promise
			},
		},
		{ queryClient: client }
	)
	let writing = store.addDocuments([{ pageContent: 'one', metadata: {} }])
	await started.promise
	client.destroy()

	await expect(writing).rejects.toBe(client.signal.reason)
	await store.close()
	embedding.resolve([[1, 2]])
	await embedding.promise
	expect(retrySession).not.toHaveBeenCalled()
})

test.each(['direct', 'sequence'] as const)(
	'%s retriever forwards the caller signal through embedding',
	async (mode) => {
		let { client, execute } = fakeClient()
		let started = Promise.withResolvers<void>()
		let embedding = Promise.withResolvers<number[]>()
		await using store = YDBVectorStore.fromExistingTable(
			{
				...embeddings,
				embedQuery: () => {
					started.resolve()
					return embedding.promise
				},
			},
			{ queryClient: client, table: 'vectors' }
		)
		let retriever = store.asRetriever()
		let identity = RunnableLambda.from((input: string) => {
			return input
		})
		let runnable = mode === 'direct' ? retriever : RunnableSequence.from([identity, retriever])
		let controller = new AbortController()

		let search = runnable.invoke('query', { signal: controller.signal })
		await started.promise

		let reason = new Error('Cancelled retrieval')
		controller.abort(reason)

		await expect(search).rejects.toBe(reason)
		embedding.resolve([1, 2])
		await embedding.promise
		expect(execute).not.toHaveBeenCalled()
	}
)

test('empty embeddings fail before schema setup', async () => {
	let { client, execute } = fakeClient()
	await using store = new YDBVectorStore(embeddings, {
		queryClient: client,
	})
	await expect(store.addVectors([[]], [{ pageContent: 'one', metadata: {} }])).rejects.toThrow(
		/dimension must be a positive integer/
	)
	await expect(store.similaritySearchVectorWithScore([], 1)).rejects.toThrow(
		/dimension must be a positive integer/
	)
	expect(execute).not.toHaveBeenCalled()
})

test('failed factory with a borrowed QueryClient leaves cleanup to its owner', async () => {
	await using client = new QueryClient(driver)
	using close = vi.spyOn(client, 'close')
	let failure = new Error('embedding not available')
	await expect(
		YDBVectorStore.fromTexts(
			['text'],
			{},
			{
				...embeddings,
				embedDocuments: async () => {
					throw failure
				},
			},
			{ queryClient: client }
		)
	).rejects.toBe(failure)
	expect(close).not.toHaveBeenCalled()
})

test('a borrowed query client can come from a different installed copy of core', async () => {
	let { client, close } = fakeClient()
	let foreignDriver = { [Symbol('ydbjs.core.registerLibrary')]() {} }
	Object.defineProperty(client, 'driver', { value: foreignDriver })
	let store = new YDBVectorStore(embeddings, { queryClient: client })
	await store.close()
	expect(close).not.toHaveBeenCalled()
})

test('concurrent close calls observe the same pool cleanup failure', async () => {
	let store = new YDBVectorStore(embeddings, { driver })
	let gate = Promise.withResolvers<void>()
	let failure = new Error('pool cleanup failed')
	let original = QueryClient.prototype.close
	using close = vi.spyOn(QueryClient.prototype, 'close').mockImplementationOnce(async function (
		this: QueryClient
	) {
		await original.call(this)
		await gate.promise
		throw failure
	})
	let result = Promise.allSettled([store.close(), store.close()])
	gate.resolve()
	expect(await result).toEqual([
		{ status: 'rejected', reason: failure },
		{ status: 'rejected', reason: failure },
	])
	await expect(store.close()).rejects.toBe(failure)
	expect(close).toHaveBeenCalledTimes(1)
})

test('invalid batches and search options fail before schema initialization', async () => {
	let { client, execute, create, validate } = fakeClient()
	let embedQuery = vi.fn(embeddings.embedQuery)

	await using store = new YDBVectorStore(
		{ ...embeddings, embedQuery },
		{
			queryClient: client,
		}
	)

	let document = { id: 'same', pageContent: 'guide', metadata: {} }
	await expect(
		store.addVectors(
			[
				[1, 0],
				[1, 0],
			],
			[document, document]
		)
	).rejects.toThrow(/Duplicate/)
	await expect(store.addVectors([[0, 0]], [document])).rejects.toThrow(/nonzero/)
	await expect(store.addVectors([[1, 0]], [{ ...document, metadata: [] }])).rejects.toThrow(
		/metadata/
	)
	await expect(
		store.addVectors([[1, 0]], [{ ...document, metadata: { value: NaN } }])
	).rejects.toThrow(/JSON/)
	await expect(
		store.addVectors([[1, 0]], [{ ...document, metadata: { toJSON: () => [] } }])
	).rejects.toThrow(/metadata/)
	// @ts-expect-error Runtime input can contain an invalid document.
	await expect(store.addVectors([[1, 0]], [{ ...document, pageContent: null }])).rejects.toThrow(
		/pageContent/
	)

	await expect(store.similaritySearch('backup', 2, { 'tenant.*': 'a' })).rejects.toThrow(/path/)
	await expect(store.delete({ ids: [...Array(4096).fill('a'), ''] })).rejects.toThrow(/ids/)
	await expect(store.maxMarginalRelevanceSearch('test', { k: 2, fetchK: 1 })).rejects.toThrow(
		/fetchK/
	)
	await expect(store.maxMarginalRelevanceSearch('test', { k: 1, lambda: NaN })).rejects.toThrow(
		/lambda/
	)

	expect(create).not.toHaveBeenCalled()
	expect(validate).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
	expect(embedQuery).not.toHaveBeenCalled()
})

test('metadata filters reject hidden keys and accessors before calling the model', async () => {
	let { client, execute } = fakeClient()
	let embedQuery = vi.fn(embeddings.embedQuery)
	await using store = YDBVectorStore.fromExistingTable(
		{ ...embeddings, embedQuery },
		{ queryClient: client, table: 'guides' }
	)

	let getter = vi.fn(() => 'docs')
	let filters = [
		{ source: 'manual', [Symbol('tenant')]: 'docs' },
		Object.defineProperty({ source: 'manual' }, 'tenant', { value: 'docs' }),
		Object.defineProperty({ source: 'manual' }, 'tenant', { enumerable: true, get: getter }),
	]

	await Promise.all(
		filters.map(async (filter) => {
			await expect(store.similaritySearch('backup', 2, filter)).rejects.toThrow(
				/metadata filter/
			)
			expect(() => store.asRetriever({ filter })).toThrow(/metadata filter/)
		})
	)

	expect(getter).not.toHaveBeenCalled()
	expect(embedQuery).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('store retrievers never silently drop or override a metadata filter', async () => {
	let { client, execute } = fakeClient()
	await using store = YDBVectorStore.fromExistingTable(embeddings, {
		queryClient: client,
		table: 'guides',
	})
	let filter = { tenant: 'viewer' }
	let vector = store.asRetriever({ filter, k: 1 })
	let searchKwargs = { fetchK: 1 }
	let diverse = store.asRetriever({ searchType: 'mmr', k: 1, filter, searchKwargs })
	let lexical = store.asRetriever({ searchType: 'fulltext', filter, k: 1 })

	filter.tenant = 'admin'
	Object.assign(searchKwargs, { filter: {} })

	await vector.invoke('backup')
	await lexical.invoke('backup')
	await diverse.invoke('backup')

	expect(execute).toHaveBeenCalledTimes(3)
	for (let [statement, parameters] of execute.mock.calls) {
		expect(statement).toContain('JSON_VALUE')
		expect(Object.values(parameters ?? {})).toContainEqual(
			expect.objectContaining({ value: 'viewer' })
		)
	}

	expect(() => store.asRetriever({ k: 1 }, filter)).toThrow(/filter/)
	// @ts-expect-error Unsupported spelling of filter.
	expect(() => store.asRetriever({ searchType: 'fulltext', filters: filter })).toThrow(/filters/)
	// @ts-expect-error A second positional argument would be ignored by LangChain.
	expect(() => store.asRetriever({ searchType: 'fulltext' }, filter)).toThrow(/filter/)
	expect(() =>
		// @ts-expect-error Search kwargs must never override the top-level filter.
		store.asRetriever({ searchType: 'mmr', filter, searchKwargs: { filter: {} } })
	).toThrow(/searchKwargs/)
	expect(() => store.asRetriever({ searchType: 'hybrid' })).toThrow(/indexEnabled/)
	expect(store.lc_kwargs).not.toHaveProperty('queryClient')
})

test('an indexed store rejects unsupported metadata filters before embedding', async () => {
	let { client, execute } = fakeClient()
	let embedQuery = vi.fn(embeddings.embedQuery)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedQuery },
		{
			queryClient: client,
			indexEnabled: true,
			indexVectorDimension: 4,
		}
	)

	let filter = { tenant: 'viewer' }

	// @ts-expect-error Hybrid retrieval does not provide pre-filtering.
	expect(() => store.asRetriever({ searchType: 'hybrid', filter })).toThrow(/filter/)
	await expect(store.similaritySearch('backup', 1, filter)).rejects.toThrow(/filter/)
	expect(execute).not.toHaveBeenCalled()
	expect(embedQuery).not.toHaveBeenCalled()
})

test('the removed dropExistingTable option fails before registration or DDL', () => {
	using register = vi.spyOn(driver, kRegisterLibrary)

	expect(() => {
		// @ts-expect-error Old JavaScript configurations must not silently change behavior.
		return new YDBVectorStore(embeddings, { driver, dropExistingTable: true })
	}).toThrow(/dropExistingTable.*drop\(\)/)
	expect(register).not.toHaveBeenCalled()
})

test('an invalid first batch does not fix a dimension or run schema setup', async () => {
	let { client, create, validate } = fakeClient()
	await using store = new YDBVectorStore(embeddings, { queryClient: client })
	let document = { id: 'one', pageContent: 'guide', metadata: {} }

	await expect(store.addVectors([[0, 0, 0]], [document])).rejects.toThrow(/nonzero/)
	expect(create).not.toHaveBeenCalled()
	expect(validate).not.toHaveBeenCalled()

	await expect(store.addVectors([[1, 0]], [document])).resolves.toEqual(['one'])
	expect(create).toHaveBeenCalledOnce()
})

test('an oversized row rejects the pending batch before embedding or writing', async () => {
	let { client, execute, create } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedDocuments },
		{ queryClient: client }
	)

	let documents = [
		{ pageContent: 'first', metadata: {} },
		{ pageContent: 'second', metadata: { payload: 'x'.repeat(8 * 1024 * 1024) } },
	]

	await expect(store.addDocuments(documents)).rejects.toThrow(/8 MiB/)
	expect(embedDocuments).not.toHaveBeenCalled()
	expect(create).not.toHaveBeenCalled()
	expect(execute).not.toHaveBeenCalled()
})

test('metadata must be valid JSON before requesting embeddings', async () => {
	let { client, create } = fakeClient()
	let embedDocuments = vi.fn(embeddings.embedDocuments)
	await using store = new YDBVectorStore(
		{ ...embeddings, embedDocuments },
		{ queryClient: client }
	)

	await expect(
		store.addDocuments([
			{ pageContent: 'valid', metadata: {} },
			{ pageContent: 'invalid', metadata: { nested: { value: Number.NaN } } },
		])
	).rejects.toThrow(/JSON/)

	expect(create).not.toHaveBeenCalled()
	expect(embedDocuments).not.toHaveBeenCalled()
})

test('a failed delete batch rolls back all previous chunks in that cleanup call', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery(request) {
			let ids = request.parameters.$p0!.value!.items
			yield statusPart(ids.length === 1 ? Status.BAD_REQUEST : Status.SUCCESS)
		},
	})
	mockTables(server)
	await using store = YDBVectorStore.fromExistingTable(embeddings, {
		driver: server.driver,
		table: 'docs',
	})

	let ids = Array.from({ length: 4097 }, (_, index) => String(index))
	await expect(store.delete({ ids, signal })).rejects.toThrow(/BAD_REQUEST/)

	expect(server.executions.map((req) => req.parameters.$p0!.value!.items.length)).toEqual([
		4096, 1,
	])
	expect(server.begins).toHaveLength(1)
	expect(server.commits).toHaveLength(0)
	expect(server.rollbacks).toHaveLength(1)
})

test('reading an unverified external layout does not bind a dimension', async () => {
	let { client, create, validate } = fakeClient()
	validate.mockResolvedValue(false)
	await using store = new YDBVectorStore(embeddings, { queryClient: client })

	await store.similaritySearchVectorWithScore([1, 0, 0], 1)
	await store.similaritySearchVectorWithScore([1, 0], 1)

	expect(create).not.toHaveBeenCalled()
	expect(validate.mock.calls.filter(([, , names]) => names === undefined)).toHaveLength(2)
})

test('invalid model and column names are rejected at construction', () => {
	for (let config of [
		{ embeddingModel: '' },
		{ embeddingModel: '  ' },
		{ columnMap: { document: 'doc.text' } },
		{ columnMap: { metadata: 'invalid field' } },
	]) {
		expect(() => new YDBVectorStore(embeddings, { driver, ...config })).toThrow(
			YDBVectorStoreConfigError
		)
	}
})
