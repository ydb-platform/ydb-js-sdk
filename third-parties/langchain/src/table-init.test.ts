import { EventEmitter, once } from 'node:events'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { YDBError } from '@ydbjs/error'
import { Driver } from '@ydbjs/core'
import { SearchCollection } from '@ydbjs/search'
import { QueryClient } from '@ydbjs/query'
import { expect, onTestFinished, test, vi } from 'vitest'

import { VectorLayout } from '../../../packages/search/src/storage.ts'
import { YDBVectorStore } from './index.ts'

type Statement = 'DROP' | 'CREATE' | 'UPSERT'

// The client boundary lets the test hold a schema response or report an unknown outcome.
function fixture(execute: (statement: Statement) => void | Promise<void>) {
	let calls: Statement[] = []
	let driver = new Driver('grpc://localhost:1/local', { 'ydb.sdk.enable_discovery': false })
	onTestFinished(() => driver.close())
	let client = Object.assign(new QueryClient(driver), {
		retrySession: (
			_options: unknown,
			callback: (session: { execute: (text: string) => Promise<void> }) => Promise<unknown>
		) =>
			callback({
				async execute(text) {
					let statement = text.split(' ', 1)[0] as Statement
					calls.push(statement)
					await execute(statement)
				},
			}),
	})
	onTestFinished(() => client.destroy())
	let create = vi.spyOn(SearchCollection.prototype, 'create').mockImplementation(async () => {
		calls.push('CREATE')
		await execute('CREATE')
	})
	let validate = vi.spyOn(VectorLayout.prototype, 'check').mockResolvedValue(true)
	onTestFinished(() => {
		create.mockRestore()
		validate.mockRestore()
	})

	let store = new YDBVectorStore(new FakeEmbeddings(), { queryClient: client })
	let add = (id: string) => store.addVectors([[1, 0]], [{ id, pageContent: id, metadata: {} }])
	return { calls, store, add }
}

test('a closing store stops new embedding requests before table initialization', async () => {
	let { store, calls } = fixture(() => {})
	using documents = vi.spyOn(store.embeddings, 'embedDocuments')
	using query = vi.spyOn(store.embeddings, 'embedQuery')
	let closing = store.close()

	await expect(store.addDocuments([{ pageContent: 'text', metadata: {} }])).rejects.toThrow(
		'Store is closed.'
	)
	await expect(store.similaritySearch('text')).rejects.toThrow('Store is closed.')
	await expect(store.similaritySearchWithScore('text')).rejects.toThrow('Store is closed.')
	await closing
	await expect(store.addDocuments([])).rejects.toThrow('Store is closed.')
	expect(documents).not.toHaveBeenCalled()
	expect(query).not.toHaveBeenCalled()
	expect(calls).toEqual([])
})

test('retries failed CREATE without dropping any existing table', async () => {
	let failure = new Error('schema creation failed')
	let creates = 0
	let { store, calls, add } = fixture((statement) => {
		if (statement === 'CREATE' && ++creates === 1) throw failure
	})
	await expect(add('first')).rejects.toBe(failure)
	await Promise.all([add('second'), add('third')])
	expect(calls).toEqual(['CREATE', 'CREATE', 'UPSERT', 'UPSERT'])
	await store.close()
})

test('operations waiting for an unconfirmed DROP observe its error until another explicit drop', async () => {
	let unknown = new YDBError(Status.UNDETERMINED, [])
	let drops = 0
	let { store, calls, add } = fixture((statement) => {
		if (statement === 'DROP' && ++drops === 1) throw unknown
	})
	let [a, b] = await Promise.allSettled([store.drop(), add('second')])
	expect(a).toEqual({ status: 'rejected', reason: unknown })
	expect(b).toEqual({ status: 'rejected', reason: unknown })
	await expect(add('third')).rejects.toBe(unknown)
	expect(calls).toEqual(['DROP'])

	await store.drop()
	await add('fourth')
	expect(calls).toEqual(['DROP', 'DROP', 'CREATE', 'UPSERT'])
	await store.close()
})

test('waits for one pending explicit drop before initializing concurrent operations', async (tc) => {
	let events = new EventEmitter()
	let entered = once(events, 'dropping', { signal: tc.signal })
	let release = once(events, 'release', { signal: tc.signal })
	let { store, calls, add } = fixture(async (statement) => {
		if (statement === 'DROP') {
			events.emit('dropping')
			await release
		}
	})
	let first = store.drop()
	await entered
	let second = store.drop()
	let a = add('a')
	let b = add('b')
	events.emit('release')
	await Promise.all([first, second, a, b])
	expect(calls).toEqual(['DROP', 'CREATE', 'UPSERT', 'UPSERT'])
	await store.close()
})

test('keeps an uncertain explicit drop visible to later writes', async () => {
	let unknown = new YDBError(Status.UNDETERMINED, [])
	let drops = 0
	let { store, calls, add } = fixture((statement) => {
		if (statement === 'DROP' && ++drops === 1) throw unknown
	})
	await add('initial')
	await expect(store.drop()).rejects.toBe(unknown)
	await expect(add('later')).rejects.toBe(unknown)
	expect(calls).toEqual(['CREATE', 'UPSERT', 'DROP'])

	await store.drop()
	await add('restored')
	expect(calls).toEqual(['CREATE', 'UPSERT', 'DROP', 'DROP', 'CREATE', 'UPSERT'])
	await store.close()
})

test('cancelling an explicit drop before CREATE finishes leaves the table usable', async (tc) => {
	let events = new EventEmitter()
	let entered = once(events, 'creating', { signal: tc.signal })
	let release = once(events, 'release', { signal: tc.signal })
	let { store, calls, add } = fixture(async (statement) => {
		if (statement === 'CREATE') {
			events.emit('creating')
			await release
		}
	})
	let first = add('first')
	await entered
	let controller = new AbortController()
	let dropping = store.drop({ signal: controller.signal })
	controller.abort()
	await expect(dropping).rejects.toBe(controller.signal.reason)
	events.emit('release')
	await first
	await add('second')
	await store.close()
	expect(calls).toEqual(['CREATE', 'UPSERT', 'UPSERT'])
})
