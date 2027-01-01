import { randomUUID } from 'node:crypto'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { expect, inject, test, vi } from 'vitest'

import { YDBRetriever, YDBVectorStore } from '../src/index.ts'

test.for(['before first use', 'after first use'] as const)(
	'preserves a row inserted by another store after explicit drop %s',
	async (when, { signal }) => {
		using driver = new Driver(inject('connectionString'))
		await driver.ready(signal)
		let table = 'langchain_reuse_' + randomUUID().replaceAll('-', '')
		let embed = new FakeEmbeddings()
		await using first = new YDBVectorStore(embed, { driver, table })
		await using other = new YDBVectorStore(embed, { driver, table })
		await using inspect = query(driver)
		let name = inspect.identifier(table)
		let add = (store: YDBVectorStore, id: string) =>
			store.addVectors([[1, 0]], [{ id, pageContent: id, metadata: {} }])
		try {
			if (when === 'after first use') await add(first, 'old')
			await first.drop()
			await add(other, 'witness')
			await add(first, 'new')
			expect(await inspect`SELECT id FROM ${name} ORDER BY id`.signal(signal)).toEqual([
				[{ id: 'new' }, { id: 'witness' }],
			])
		} finally {
			await inspect`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(5_000))
		}
	}
)

test('delete rechecks the mapped key after dropping and reopening a table', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	let table = 'lc_key_' + randomUUID().replaceAll('-', '')
	let name = sql.identifier(table)
	await using store = new YDBVectorStore(new FakeEmbeddings(), {
		sql,
		table,
		columnMap: { id: 'documentId' },
	})

	try {
		let doc = { id: '42', pageContent: 'example', metadata: {} }
		await store.addVectors([[1, 0]], [doc], { signal })
		await store.delete({ ids: ['42'], signal })
		await store.drop({ signal })

		await sql`CREATE TABLE ${name} (
			tenant Utf8 NOT NULL,
			documentId Utf8 NOT NULL,
			PRIMARY KEY (tenant, documentId)
		)`.signal(signal)
		await sql`UPSERT INTO ${name} (tenant, documentId)
			VALUES ('A', '42'), ('B', '42')`.signal(signal)

		await expect(store.delete({ ids: ['42'], signal })).rejects.toThrow(/primary key/i)

		let [rows] = await sql`SELECT tenant FROM ${name} ORDER BY tenant`.signal(signal)
		expect(rows).toEqual([{ tenant: 'A' }, { tenant: 'B' }])
	} finally {
		await sql`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(15_000))
	}
})

test('a failed CREATE after an explicit drop does not remove another writer’s table', async ({
	signal,
}) => {
	using worker = new Driver(inject('connectionString'))
	using observer = new Driver(inject('connectionString'))
	await Promise.all([worker.ready(signal), observer.ready(signal)])
	let table = 'langchain_create_' + randomUUID().replaceAll('-', '')
	let embed = new FakeEmbeddings()
	await using inspect = query(observer)
	let name = inspect.identifier(table)
	await using first = new YDBVectorStore(embed, {
		driver: worker,
		table,
	})
	await using other = new YDBVectorStore(embed, { driver: observer, table })
	let failure = new Error('schema creation unavailable')
	let creates = 0
	let createClient = worker.createClient.bind(worker)
	worker.createClient = (service, ...target) =>
		new Proxy(createClient(service, ...target), {
			get(rpc, key) {
				let method = Reflect.get(rpc, key)
				if (key !== 'createTable') return method
				return (...args: unknown[]) => {
					// Make only the first provisioning attempt fail before dispatch.
					if (++creates === 1) throw failure
					return Reflect.apply(method, rpc, args)
				}
			},
		})
	try {
		await inspect`CREATE TABLE ${name} (id Utf8, PRIMARY KEY (id))`.signal(signal)
		await first.drop({ signal })
		let doc = (id: string) => ({ id, pageContent: id, metadata: {} })
		await expect(first.addVectors([[1, 0]], [doc('first')])).rejects.toBe(failure)
		await other.addVectors([[1, 0]], [doc('witness')])
		await first.addVectors([[1, 0]], [doc('new')])
		expect(await inspect`SELECT id FROM ${name} ORDER BY id`.signal(signal)).toEqual([
			[{ id: 'new' }, { id: 'witness' }],
		])
	} finally {
		await inspect`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(5_000))
	}
})

test('separate stores and retrievers check the persisted dimension and model before using an existing table', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'lc_model_' + randomUUID().replaceAll('-', '')
	let embeddings = {
		embedDocuments: async () => [[1, 0]],
		embedQuery: async () => [1, 0],
	}
	let base = { sql, table, embeddingModel: 'model-v1' }
	await using first = new YDBVectorStore(embeddings, base)

	try {
		await first.addDocuments([{ id: 'ok', pageContent: 'valid', metadata: {} }], { signal })

		await using other = new YDBVectorStore(embeddings, { ...base, embeddingModel: 'model-v2' })
		let doc = { id: 'bad', pageContent: 'invalid', metadata: {} }
		await expect(other.addVectors([[1, 0]], [doc], { signal })).rejects.toThrow(/model/i)

		let provider = {
			embedDocuments: vi.fn(embeddings.embedDocuments),
			embedQuery: vi.fn(embeddings.embedQuery),
		}
		await using indexed = YDBVectorStore.fromExistingTable(provider, {
			...base,
			embeddingModel: 'model-v2',
			indexEnabled: true,
			indexVectorDimension: 2,
		})

		await expect(indexed.addDocuments([doc], { signal })).rejects.toThrow(/model/i)
		await expect(indexed.asRetriever().invoke('test', { signal })).rejects.toThrow(/model/i)
		await expect(
			indexed.asRetriever({ searchType: 'hybrid' }).invoke('test', { signal })
		).rejects.toThrow(/model/i)

		expect(provider.embedDocuments).not.toHaveBeenCalled()
		expect(provider.embedQuery).not.toHaveBeenCalled()

		await using reopened = YDBVectorStore.fromExistingTable(embeddings, base)
		await expect(reopened.addVectors([[1, 0, 0]], [doc], { signal })).rejects.toThrow(
			/dimension/i
		)
		await expect(reopened.similaritySearchVectorWithScore([0, 1, 0], 1)).rejects.toThrow(
			/dimension/i
		)

		let results = await reopened.similaritySearch('test', 2)
		expect(results.map((hit) => hit.id)).toEqual(['ok'])

		await using reader = new YDBRetriever({
			...base,
			mode: 'knn',
			embeddings,
			embeddingModel: 'model-v2',
		})
		await expect(reader.invoke('test', { signal })).rejects.toThrow(/model/i)
		expect(await sql`SELECT id FROM ${sql.identifier(table)}`.signal(signal)).toEqual([
			[{ id: 'ok' }],
		])

		await first.drop({ signal })
		await first.addVectors([[1, 0, 0]], [doc], { signal })
		expect((await first.similaritySearchVectorWithScore([1, 0, 0], 1))[0]?.[0].id).toBe('bad')
	} finally {
		await first.drop({ signal: AbortSignal.timeout(15_000) })
	}
})

test('a write queued during drop uses the new table and keeps its input snapshot', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	let table = 'lc_drop_' + randomUUID().replaceAll('-', '')
	await using store = new YDBVectorStore(new FakeEmbeddings(), { driver, table })
	let document = { id: 'one', pageContent: 'test', metadata: { source: 'manual' } }

	try {
		await store.addVectors([[1, 0]], [document], { signal })

		let dropping = store.drop({ signal })
		let writing = store.addVectors([[1, 0, 0]], [document], { signal })
		document.metadata.source = 'changed'
		await Promise.all([dropping, writing])

		let [match] = await store.similaritySearchVectorWithScore([1, 0, 0], 1)
		expect(match?.[0].metadata).toEqual({ source: 'manual' })
	} finally {
		await store.drop({ signal: AbortSignal.timeout(15_000) })
	}
})
