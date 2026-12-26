import { randomUUID } from 'node:crypto'

import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { JsonType, Utf8Type } from '@ydbjs/value/primitive'

import { SearchCollection } from '../src/index.ts'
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

	let table = 'json_paths_' + randomUUID().replaceAll('-', '')
	await using docs = new SearchCollection(sql, {
		table,
		id: new Utf8Type(),
		fields: { metadata: new JsonType() },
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

		let count = (jsonPath: string, eq: string) => {
			return docs.count({ filter: { metadata: { jsonPath, eq } } }, signal)
		}

		expect(await count('tenant.id', 'abc')).toBe(2n)
		expect(await count('"tenant.id"', 'abc')).toBe(1n)
		expect(await count(JSON.stringify(key), 'yes')).toBe(1n)
		expect(await count('tenant.id', 'missing')).toBe(0n)
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})

test('strict JSON predicates distinguish strings, array members, null and missing fields', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'strict_json_' + randomUUID().replaceAll('-', '')

	await using docs = new SearchCollection(sql, {
		table,
		id: new Utf8Type(),
		fields: { metadata: new JsonType() },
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
		let jsonPath = 'tenant.id'

		expect(await docs.count({ filter: { metadata: { jsonPath, exists: true } } }, signal)).toBe(
			3n
		)
		expect(
			await docs.count({ filter: { metadata: { jsonPath, exists: false } } }, signal)
		).toBe(2n)
		expect(
			await docs.deleteWhere(
				{ filter: { metadata: { jsonPath, stringEquals: '1' } }, maxRows: 1 },
				signal
			)
		).toBe(1)
		expect(await docs.get(['string'], signal)).toEqual([])
		expect(await docs.count(signal)).toBe(4n)
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})
