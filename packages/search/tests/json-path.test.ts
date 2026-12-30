import { randomUUID } from 'node:crypto'

import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { escJsonPathKey } from '../src/json-path.ts'

type PathRow = { path: string }

test('JSONPath keys remain one SQL string literal', async (tc) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await using client = new QueryClient(driver)

	let key = "field\\' AS Utf8); SELECT 999 AS injected; --"
	let literal = "'$." + escJsonPathKey(key) + "'"

	let { resultSets } = await client.retrySession({ signal: tc.signal }, (session) => {
		return session.execute<[PathRow]>(`SELECT CAST(${literal} AS Utf8) AS path;`)
	})

	expect(resultSets).toHaveLength(1)
	expect(resultSets[0].rows).toEqual([{ path: '$.' + key }])
})

test('JSON member filters distinguish nested fields and literal keys', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	await using docs = new SearchCollection(sql, {
		table: 'json_paths_' + randomUUID().replaceAll('-', ''),
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), metadata: new JsonType() },
		columns: { metadata: 'doc-meta' },
	})

	await docs.create(signal)

	try {
		let key = String.raw`editor's\shelf`

		await docs.upsert(
			[
				{
					id: 'a',
					metadata: { tenant: { id: 'abc' }, 'tenant.id': 'other', [key]: 'yes' },
				},
				{ id: 'b', metadata: { tenant: { id: 'abc' }, 'tenant.id': 'abc' } },
			],
			signal
		)

		let count = (path: string, value: string) => {
			return docs.count({ filter: { metadata: { [path]: value } } }, signal)
		}

		expect(await count('tenant.id', 'abc')).toBe(2n)
		expect(await count('"tenant.id"', 'abc')).toBe(1n)
		expect(await count(JSON.stringify(key), 'yes')).toBe(1n)
		expect(await count('tenant.id', 'missing')).toBe(0n)
	} finally {
		await sql`DROP TABLE ${docs.table}`.signal(AbortSignal.timeout(15_000))
	}
})

test('JSON filters distinguish strict equality, scalar text and missing members', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)

	await using docs = new SearchCollection(sql, {
		table: 'strict_json_' + randomUUID().replaceAll('-', ''),
		primaryKey: ['id'],
		fields: { id: new Utf8Type(), metadata: new JsonType() },
	})
	await docs.create(signal)

	try {
		await docs.upsert(
			[
				{ id: 'string', metadata: { tenant: { id: '1' } } },
				{ id: 'number', metadata: { tenant: { id: 1 } } },
				{ id: 'array', metadata: { tenant: [{ id: '1' }] } },
				{ id: 'null', metadata: { tenant: { id: null } } },
				{ id: 'absent', metadata: {} },
			],
			signal
		)

		let present = { metadata: { 'tenant.id': { exists: true } } }
		let missing = { metadata: { 'tenant.id': { exists: false } } }
		expect(await docs.count({ filter: present }, signal)).toBe(3n)
		expect(await docs.count({ filter: missing }, signal)).toBe(2n)

		let asText = docs.where({ metadata: { 'tenant.id': { textEquals: '1' } } })
		let [matches] = await sql`
			SELECT id FROM ${docs.table} WHERE ${asText} ORDER BY id
		`.signal(signal)
		expect(matches).toEqual([{ id: 'array' }, { id: 'number' }, { id: 'string' }])

		let filter = { metadata: { 'tenant.id': '1' } }
		expect(await docs.deleteWhere({ filter, maxRows: 1 }, signal)).toBe(1)
		expect(await docs.get(['string'], signal)).toEqual([])
		expect(await docs.count(signal)).toBe(4n)
	} finally {
		await sql`DROP TABLE ${docs.table}`.signal(AbortSignal.timeout(15_000))
	}
})

test('KNN and a tagged self-join share a scoped filter on mapped columns', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver, { poolOptions: { maxSize: 1 } })

	await using docs = new SearchCollection(sql, {
		table: 'thread_docs_' + randomUUID().replaceAll('-', ''),
		primaryKey: ['id'],
		fields: {
			id: new Utf8Type(),
			parentId: new Utf8Type(),
			language: new Utf8Type(),
			metadata: new JsonType(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
		columns: { language: 'locale', metadata: 'doc-meta' },
	})

	await docs.create(signal)

	try {
		let thread = { thread_id: "reader's thread" }
		let row = { parentId: 'root', language: 'ru', embedding: [1, 0] }

		await docs.upsert(
			[
				{ ...row, id: 'root', language: 'en', metadata: {} },
				{ ...row, id: 'reply', metadata: thread },
				{ ...row, id: 'scoped', metadata: { ...thread, skillScope: null } },
				{ ...row, id: 'other', metadata: { thread_id: 'other' } },
				{ ...row, id: 'translation', language: 'en', metadata: thread },
			],
			signal
		)

		let filter = { language: 'ru', metadata: { ...thread, skillScope: { exists: false } } }
		let hits = await docs.knn(
			{
				field: 'embedding',
				similarity: 'cosine',
				vector: [1, 0],
				filter,
				fields: [],
				limit: 5,
			},
			signal
		)
		expect(hits.map((hit) => hit.key)).toEqual(['reply'])

		let condition = docs.where(filter, { alias: 'd' })
		let [replies] = await sql`
			SELECT d.id AS id
			FROM ${docs.table} AS d
			INNER JOIN ${docs.table} AS p ON d.parentId = p.id
			WHERE p.id = ${'root'} AND ${condition} AND p.locale = ${'en'}
		`.signal(signal)
		expect(replies).toEqual([{ id: 'reply' }])

		await sql.begin({ signal }, async (tx) => {
			await docs
				.withTransaction(tx)
				.patch('reply', { metadata: { ...thread, skillScope: 'private' } })

			let [remaining] = await tx`
				SELECT d.id AS id FROM ${docs.table} AS d WHERE ${condition}
			`
			expect(remaining).toEqual([])
		})
	} finally {
		await sql`DROP TABLE ${docs.table}`.signal(AbortSignal.timeout(15_000))
	}
})
