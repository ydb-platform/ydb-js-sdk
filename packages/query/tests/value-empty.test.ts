import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { QueryClient, query } from '@ydbjs/query'
import { EmptyDict, EmptyList } from '@ydbjs/value/empty'

type EmptyRow = { list: unknown[]; dict: Map<unknown, unknown> }

function createDriver() {
	return new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
}

test('tagged SQL binds null and empty containers in fragments and named parameters', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)
	let fields = sql.fragment`${null} AS missing, ${[]} AS list`
	let result =
		await sql`SELECT ${fields}, ${new Map()} AS dict, ${new Set()} AS items, $p0 AS x, $n AS n`
			.param('p0', 42)
			.param('n', null)
			.signal(tc.signal)

	expect(result).toEqual([
		[{ missing: null, list: [], dict: new Map(), items: [], x: 42, n: null }],
	])
})

test('session execution preserves distinct empty parameter types', async (tc) => {
	using driver = createDriver()
	await using client = new QueryClient(driver)
	let result = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute(
			'SELECT $list, $dict, $items, $emptyList, $emptyDict',
			{
				list: [],
				dict: new Map(),
				items: new Set(),
				emptyList: new EmptyList(),
				emptyDict: new EmptyDict(),
			},
			{ rowMode: 'array' }
		)
	)
	let set = result.resultSets[0]!
	expect(set.rows).toEqual([[[], new Map(), [], [], new Map()]])
	expect(set.columns.map((column) => column.type?.type.case)).toEqual([
		'listType',
		'dictType',
		'tupleType',
		'emptyListType',
		'emptyDictType',
	])
})

test('generated declarations preserve reserved and escaped Struct field names', async (tc) => {
	using driver = createDriver()
	await using client = new QueryClient(driver)
	let record = { optional: null, list: [], 'a\\b`c': { dict: new Map() } }
	let result = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute('SELECT $record AS item', { record })
	)
	expect(result.resultSets[0]?.rows).toEqual([{ item: record }])
})

test('transaction streams bind nested nulls alongside an explicitly typed parameter', async (tc) => {
	using driver = createDriver()
	await using client = new QueryClient(driver)
	let record = { 'display name': null, labels: new Map([['key', null]]) }
	let rows = await client.retryTransaction({ signal: tc.signal }, async (tx) => {
		let text = 'DECLARE $id AS Int32; SELECT $id AS id, $record AS item'
		let stream = tx.stream(text, { id: 42, record })
		let result = []
		for await (let part of stream) result.push(...part.rows)
		return result
	})
	expect(rows).toEqual([{ id: 42, item: record }])
})

test('tagged SQL binds explicitly declared EmptyList and EmptyDict parameters', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)

	let result = await sql<[EmptyRow]>`
		DECLARE $list AS EmptyList;
		DECLARE $dict AS EmptyDict;
		SELECT $list AS list, $dict AS dict;
	`
		.parameter('list', new EmptyList())
		.parameter('dict', new EmptyDict())
		.signal(tc.signal)

	expect(result[0]![0]).toEqual({ list: [], dict: new Map() })
})

test('untyped empty server containers decode to native empty containers', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)
	expect(await sql`SELECT [] AS list, AsDict() AS dict`.signal(tc.signal)).toEqual([
		[{ list: [], dict: new Map() }],
	])
})
