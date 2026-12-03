import { expect, test, vi } from 'vitest'
import { withResolvers } from '@ydbjs/abortable'
import { Driver, kRegisterLibrary } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query/client'
import { YDBDebugLogger } from '@ydbjs/debug'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import type { Document } from '@langchain/core/documents'

import { YDBVectorStoreConfigError, YDBVectorStoreError } from './errors.ts'
import { YDBSearchStrategy, YDBVectorStore, type YDBVectorStoreConfig } from './vectorstore.ts'

// SessionPool only stashes `driver` in its constructor — it never calls
// driver methods until a session is acquired. We also need a no-op
// `kRegisterLibrary` since the store calls it during construction.
let stubDriver = { [kRegisterLibrary]() {} } as unknown as Driver
let embeddings: EmbeddingsInterface = {
	embedDocuments: async (docs) => docs.map(() => [0, 0, 0, 0]),
	embedQuery: async () => [0, 0, 0, 0],
}

// ── constructor validation ────────────────────────────────────────────────

test('throws YDBVectorStoreConfigError for an empty connectionString', () => {
	expect(() => new YDBVectorStore(embeddings, { connectionString: '' })).toThrow(
		YDBVectorStoreConfigError
	)
})

test('throws when neither driver nor connectionString is provided', () => {
	expect(
		() =>
			// @ts-expect-error — exercising the runtime guard for the union shape.
			new YDBVectorStore(embeddings, {})
	).toThrow(/Either `driver` or a non-empty `connectionString`/)
})

test('treats { driver, connectionString: undefined } as the driver branch', () => {
	// @ts-expect-error — partial union shape that the runtime should handle.
	let store = new YDBVectorStore(embeddings, { driver: stubDriver, connectionString: undefined })

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test('throws YDBVectorStoreConfigError for an unknown search strategy', () => {
	expect(
		() =>
			new YDBVectorStore(embeddings, {
				driver: stubDriver,
				// @ts-expect-error — exercising the runtime guard against TS-bypass.
				strategy: 'BogusStrategy',
			})
	).toThrow(/Unknown search strategy: "BogusStrategy"/)
})

test.each([
	['batchSize', 0],
	['batchSize', -1],
	['batchSize', 1.5],
])('throws YDBVectorStoreConfigError for non-positive-integer %s = %s', (field, value) => {
	let make = () => new YDBVectorStore(embeddings, { driver: stubDriver, [field]: value })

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
			driver: stubDriver,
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

test('accepts a valid index-enabled config', () => {
	let store = new YDBVectorStore(embeddings, {
		driver: stubDriver,
		indexEnabled: true,
		indexVectorDimension: 1536,
		indexConfigLevels: 3,
		indexConfigClusters: 256,
		indexTreeSearchTopSize: 4,
		batchSize: 100,
	})

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test('accepts a minimal config without index', () => {
	let store = new YDBVectorStore(embeddings, { driver: stubDriver })

	expect(store).toBeInstanceOf(YDBVectorStore)
})

// ── static helpers ────────────────────────────────────────────────────────

test('fromExistingTable accepts a config with table name', () => {
	let store = YDBVectorStore.fromExistingTable(embeddings, {
		driver: stubDriver,
		table: 'existing_table',
	})

	expect(store).toBeInstanceOf(YDBVectorStore)
})

test('every declared strategy is constructable', () => {
	for (let strategy of Object.values(YDBSearchStrategy)) {
		let store = new YDBVectorStore(embeddings, { driver: stubDriver, strategy })
		expect(store).toBeInstanceOf(YDBVectorStore)
	}
})

test.for([[], ['one', 'two'], [''], [1], 'one'])(
	'rejects invalid explicit IDs %j before embedding or schema setup',
	async (ids) => {
		let embedDocuments = vi.fn(embeddings.embedDocuments)
		let ready = vi.fn()
		let driver = { ...stubDriver, ready } as unknown as Driver
		await using store = new YDBVectorStore({ ...embeddings, embedDocuments }, { driver })
		let docs = [{ pageContent: 'one', metadata: {} }]
		let options = { ids: ids as string[] }
		await expect(store.addDocuments(docs, options)).rejects.toThrow(/ids/i)
		await expect(store.addVectors([[1, 2]], docs, options)).rejects.toThrow(/ids/i)
		expect(embedDocuments).not.toHaveBeenCalled()
		expect(ready).not.toHaveBeenCalled()
	}
)

test('validates store options before registering the adapter on the driver', () => {
	let register = vi.fn()
	let driver = { [kRegisterLibrary]: register } as unknown as Driver
	expect(() => new YDBVectorStore(embeddings, { driver, batchSize: 0 })).toThrow(
		YDBVectorStoreConfigError
	)
	expect(register).not.toHaveBeenCalled()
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
	using closePool = vi
		.spyOn(QueryClient.prototype, 'close')
		.mockImplementation(async function (this: QueryClient) {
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

test('preserves legacy driver and connection string precedence over unrelated queryClient fields', async () => {
	let extra = {
		get queryClient() {
			throw new Error('Legacy options must not read queryClient')
		},
	}
	let byDriver = Object.assign(Object.create(extra), { driver: stubDriver })
	let byString = Object.assign(Object.create(extra), {
		connectionString: 'grpc://localhost:1/local',
		driverOptions: { 'ydb.sdk.enable_discovery': false },
	})
	await using first = new YDBVectorStore(embeddings, byDriver)
	await using second = new YDBVectorStore(embeddings, byString)
	expect(first).toBeInstanceOf(YDBVectorStore)
	expect(second).toBeInstanceOf(YDBVectorStore)
})

test('rejects a borrowed client with connection options', async () => {
	await using client = new QueryClient(stubDriver)
	expect(
		() =>
			new YDBVectorStore(embeddings, {
				queryClient: client,
				driverOptions: {},
			} as unknown as YDBVectorStoreConfig)
	).toThrow(YDBVectorStoreConfigError)
})

test('failed factory with a borrowed QueryClient leaves cleanup to its owner', async () => {
	await using client = new QueryClient(stubDriver)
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

test('addDocuments still embeds once and delegates ordinary arrays to an existing subclass', async () => {
	let originalDocs = [
		{ pageContent: 'first', metadata: {} },
		{ pageContent: 'second', metadata: {} },
	]
	let vectors = [
		[1, 2],
		[3, 4],
	]
	let embedDocuments = vi.fn(async () => vectors)
	let dispatches = 0
	class LegacyStore extends YDBVectorStore {
		override async addVectors(values: number[][], docs: Document[]): Promise<string[]> {
			dispatches++
			expect(values).toBe(vectors)
			expect(docs).toBe(originalDocs)
			return ['a', 'b']
		}
	}
	await using store = new LegacyStore(
		{ ...embeddings, embedDocuments },
		{ driver: stubDriver, batchSize: 1 }
	)
	expect(await store.addDocuments(originalDocs)).toEqual(['a', 'b'])
	expect(embedDocuments).toHaveBeenCalledTimes(1)
	expect(embedDocuments).toHaveBeenCalledWith(['first', 'second'])
	expect(dispatches).toBe(1)
})

test('requires a boolean before enabling an initial table drop', () => {
	expect(
		() =>
			new YDBVectorStore(embeddings, {
				driver: stubDriver,
				// @ts-expect-error JavaScript applications can pass strings from configuration.
				dropExistingTable: 'false',
			})
	).toThrow(/dropExistingTable must be a boolean/)
})

test('rejects a non-boolean deleteAll before requesting a session', async () => {
	let client = new QueryClient(stubDriver)
	using start = vi
		.spyOn(client, 'retrySession')
		.mockRejectedValue(new Error('unexpected schema operation'))
	await using store = new YDBVectorStore(embeddings, { queryClient: client })
	try {
		// @ts-expect-error JavaScript applications can pass strings from configuration.
		await expect(store.delete({ deleteAll: 'false' })).rejects.toThrow(
			/deleteAll must be a boolean/
		)
		expect(start).not.toHaveBeenCalled()
	} finally {
		await client.close()
	}
})

test('concurrent close calls observe the same pool cleanup failure', async () => {
	let store = new YDBVectorStore(embeddings, { driver: stubDriver })
	let gate = withResolvers<void>()
	let failure = new Error('pool cleanup failed')
	let original = QueryClient.prototype.close
	using close = vi
		.spyOn(QueryClient.prototype, 'close')
		.mockImplementationOnce(async function (this: QueryClient) {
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
	await store.close()
	expect(close).toHaveBeenCalledTimes(1)
})
