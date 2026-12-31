import { randomUUID } from 'node:crypto'

import { Mastra } from '@mastra/core/mastra'
import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test } from 'vitest'

import { YDBVector } from '../src/index.ts'

test('Mastra and native callers share durable vectors, updates, groups and original IDs', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await driver.ready(signal)

	await using queryClient = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	let sql = query(queryClient)

	let id = 'docs_' + randomUUID().replaceAll('-', '')
	let config = { id, queryClient, maxGroupRows: 10 }
	let mastra = new Mastra({ vectors: { ydb: new YDBVector(config) }, logger: false })
	let store = mastra.getVector('ydb')

	let indexName = 'guides'
	let layout = { indexName, dimension: 2, metadataFields: ['source'], signal }
	await store.createIndex(layout)

	try {
		await store.createIndex(layout)
		await expect(store.createIndex({ ...layout, dimension: 4 })).rejects.toThrow(/different/)

		let ids = await store.upsert({
			indexName,
			ids: ['a', 'b', 'c'],
			vectors: [
				[1, 0],
				[0, 1],
				[1, 0],
			],
			metadata: [
				{ source: 'docs', text: 'intro' },
				{ source: 'docs', text: 'end' },
				{ source: 'wiki', text: 'wiki' },
			],
			signal,
		})

		expect(ids).toEqual(['a', 'b', 'c'])

		{
			await using independent = new YDBVector({
				id,
				connectionString: inject('connectionString'),
			})

			expect(await independent.listIndexes(signal)).toEqual([indexName])
			expect(await independent.describeIndex({ indexName, signal })).toMatchObject({
				count: 3,
			})
		}

		{
			await using shared = new YDBVector({ id, driver })
			expect(await shared.describeIndex({ indexName, signal })).toMatchObject({ count: 3 })
		}

		let reopened = new YDBVector({ id, sql, maxGroupRows: 10 })
		expect(await reopened.listIndexes(signal)).toEqual([indexName])
		expect(await reopened.describeIndex({ indexName, signal })).toEqual({
			dimension: 2,
			metric: 'cosine',
			count: 3,
		})

		let request = {
			indexName,
			queryVector: [1, 0],
			filter: { source: { $eq: 'docs' } },
			signal,
		}

		expect(await reopened.query({ ...request, includeVector: true })).toEqual([
			{ id: 'a', score: 1, metadata: { source: 'docs', text: 'intro' }, vector: [1, 0] },
			{ id: 'b', score: 0, metadata: { source: 'docs', text: 'end' }, vector: [0, 1] },
		])

		await using native = new SearchCollection(sql, {
			table: store.tableName(indexName),
			primaryKey: ['id'],
			fields: {
				id: new Utf8Type(),
				embedding: { vector: Float32Vector, dimensions: 2 },
				metadata: new JsonType(),
				meta_source: new Utf8Type(),
			},
		})

		await native.validate(signal)
		expect(await native.get(['b'], { fields: ['meta_source'] }, signal)).toEqual([
			{ id: 'b', meta_source: 'docs' },
		])

		await native.patch('b', { embedding: [1, 0] }, signal)
		await store.updateVector({
			indexName,
			id: 'a',
			update: { vector: [0, 1], metadata: { source: 'wiki', text: 'changed' } },
			signal,
		})

		expect(await reopened.query(request)).toEqual([
			{ id: 'b', score: 1, metadata: { source: 'docs', text: 'end' } },
		])

		let replacement = {
			indexName,
			deleteFilter: { source: 'wiki' },
			metadata: [{ source: 'wiki', text: 'new' }],
			vectors: [[1, 0]],
			signal,
		}

		await expect(reopened.upsert({ ...replacement, ids: ['b'] })).rejects.toThrow(
			/another group/
		)

		await reopened.upsert({ ...replacement, ids: ['d'] })
		expect(await native.count(signal)).toBe(2n)

		await store.deleteVector({ indexName, id: 'd', signal })
		await reopened.deleteVectors({ indexName, filter: { source: 'docs' }, signal })
		expect(await native.count(signal)).toBe(0n)
	} finally {
		await store.deleteIndex({ indexName, signal: AbortSignal.timeout(15000) })
	}

	expect(await store.listIndexes(signal)).toEqual([])
})

test('recreating a Mastra index changes its ranking without affecting other indexes', async ({
	signal,
}) => {
	await using store = new YDBVector({
		id: randomUUID(),
		connectionString: inject('connectionString'),
	})

	async function populate(indexName: string, metric: 'cosine' | 'dotproduct') {
		await store.createIndex({ indexName, dimension: 2, metric, signal })
		await store.upsert({
			indexName,
			ids: ['parallel', 'long'],
			vectors: [
				[1, 0],
				[10, 10],
			],
			signal,
		})
	}

	async function best(indexName: string) {
		let hits = await store.query({ indexName, queryVector: [1, 0], topK: 1, signal })
		return hits[0]?.id
	}

	try {
		await populate('docs', 'cosine')
		await populate('other', 'dotproduct')
		expect(await best('docs')).toBe('parallel')
		expect(await best('other')).toBe('long')

		await store.deleteIndex({ indexName: 'docs', signal })
		await populate('docs', 'dotproduct')
		expect(await best('docs')).toBe('long')
		expect(await best('other')).toBe('long')
	} finally {
		let cleanup = AbortSignal.timeout(15_000)
		let names = await store.listIndexes(cleanup)
		await Promise.all(
			names.map((indexName) => store.deleteIndex({ indexName, signal: cleanup }))
		)
	}
})

test('an unrelated table cannot be adopted or dropped by matching its path', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await driver.ready(signal)
	await using sql = query(driver)

	let store = new YDBVector({ id: 'store_' + randomUUID(), sql })
	let indexName = 'docs'
	let table = sql.identifier(store.tableName(indexName))

	await sql`CREATE TABLE ${table} (id Utf8 NOT NULL, PRIMARY KEY (id))`.signal(signal)

	try {
		await expect(store.deleteIndex({ indexName, signal })).rejects.toThrow(/managed/)

		let [result] = await sql`SELECT COUNT(*) AS n FROM ${table}`.signal(signal)
		expect(result).toEqual([{ n: 0n }])
	} finally {
		await sql`DROP TABLE IF EXISTS ${table}`.signal(AbortSignal.timeout(15000))
	}
})
