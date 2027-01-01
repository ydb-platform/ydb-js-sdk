import { randomUUID } from 'node:crypto'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow'
import { expect, inject, test } from 'vitest'

import { YdbDatabase } from '../src/YdbDatabase.node.ts'
import { YdbQueryTool } from '../src/YdbQueryTool.node.ts'

function context(signal: AbortSignal, options: IDataObject, input: IDataObject[] = [{}]) {
	let parameters: IDataObject = { maxRows: 100, batchSize: 100, ...options }

	return {
		getCredentials: async () => ({
			connectionString: inject('connectionString'),
			auth: 'anonymous',
		}),
		getNode: () => ({ parameters }),
		getInputData: () => input.map((json) => ({ json })),
		getExecutionCancelSignal: () => signal,
		getNodeParameter(name: string, index: number, fallback: unknown) {
			return name === 'data' ? input[index] : (parameters[name] ?? fallback)
		},
	} as unknown as IExecuteFunctions
}

test('Database maps actual table types and preserves item links, nulls and omitted fields across batches', async ({
	signal,
}) => {
	let table = 'n8n_table_' + randomUUID().replaceAll('-', '')
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let path = sql.identifier(table)
	let node = new YdbDatabase()

	async function run(
		operation: string,
		options: IDataObject = {},
		data?: IDataObject[]
	): Promise<INodeExecutionData[]> {
		let result = await node.execute.call(
			context(signal, { operation, table, ...options }, data)
		)

		return result[0]!
	}

	await sql`CREATE TABLE ${path} (id Uint64 NOT NULL, label Utf8, qty Uint32, PRIMARY KEY (id))`.signal(
		signal
	)

	try {
		expect((await run('listTables')).some((item) => item.json.name === table)).toBe(true)
		expect(await run('describeTable')).toMatchObject([
			{
				json: {
					primaryKey: ['id'],
					columns: { id: 'Uint64', label: 'Utf8?', qty: 'Uint32?' },
				},
			},
		])

		let id = '18446744073709551615'
		await run('insert', {}, [{ id, label: 'old', qty: 5 }])

		let rows = [
			{ id, label: null },
			{ id: '9007199254740993', label: 'other' },
			{ id, qty: 8 },
		]

		expect(await run('bulkUpsert', {}, rows)).toEqual([
			{ json: { acknowledged: 2 }, pairedItem: [{ item: 0 }, { item: 1 }] },
			{ json: { acknowledged: 1 }, pairedItem: [{ item: 2 }] },
		])
		expect(await run('select', { filters: { id } })).toEqual([
			{ json: { id, label: null, qty: 8 }, pairedItem: { item: 0 } },
		])

		await run('update', {}, [{ id, qty: 9 }])
		await run('upsert', {}, [{ id, label: 'changed' }])

		let request = {
			query: `SELECT id, label, qty FROM ${table} WHERE id=$id`,
			parameterTypes: { id: 'Uint64' },
			parameters: { id },
		}

		expect(await new YdbQueryTool().execute.call(context(signal, request))).toEqual([
			[{ json: { id, label: 'changed', qty: 9 } }],
		])

		await expect(run('delete', {}, [{ label: 'changed' }])).rejects.toThrow('primary key')
		await expect(
			new YdbQueryTool().execute.call(context(signal, { query: `DELETE FROM ${table}` }))
		).rejects.toThrow(/read.only/i)
		expect(await run('select', { filters: { id } })).toEqual([
			{ json: { id, label: 'changed', qty: 9 }, pairedItem: { item: 0 } },
		])

		await expect(
			run('bulkUpsert', { batchSize: 1 }, [
				{ id, qty: 12 },
				{ id, unknown: 1 },
			])
		).rejects.toThrow('1 of 2 input items acknowledged')
		expect(await run('select', { columns: ['qty'], filters: { id } })).toEqual([
			{ json: { qty: 12 }, pairedItem: { item: 0 } },
		])

		await run('delete', {}, [{ id }])
		expect(await run('executeQuery', request)).toEqual([])
		expect(await run('select', { columns: ['id'] })).toMatchObject([
			{ json: { id: '9007199254740993' } },
		])
	} finally {
		await sql`DROP TABLE ${path}`.signal(AbortSignal.timeout(10000))
	}
})

test('Bulk Upsert accepts column names that are YQL type names', async ({ signal }) => {
	let table = 'n8n_table_' + randomUUID().replaceAll('-', '')
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let path = sql.identifier(table)

	await sql`CREATE TABLE ${path} (
		id Uint32 NOT NULL, \`list\` Utf8 NOT NULL, \`optional\` Utf8, PRIMARY KEY (id)
	)`.signal(signal)

	try {
		let rows = [
			{ id: 1, list: 'first', optional: null },
			{ id: 2, list: 'second', optional: 'value' },
		]

		let node = new YdbDatabase()
		await node.execute.call(context(signal, { operation: 'bulkUpsert', table }, rows))

		expect(await sql`SELECT * FROM ${path} ORDER BY id`.signal(signal)).toEqual([rows])
	} finally {
		await sql`DROP TABLE ${path}`.signal(AbortSignal.timeout(10_000))
	}
})

test('Query Tool binds parameters as values and rejects dynamic query text', async ({ signal }) => {
	let text = 'SELECT $id AS id, $note AS note'
	let note = "O'Reilly"

	let request = {
		query: text,
		parameterTypes: { id: 'Int64', note: 'Utf8' },
		parameters: { id: '-9223372036854775808', note },
	}

	let node = new YdbQueryTool()

	expect(await node.execute.call(context(signal, request))).toEqual([
		[{ json: { id: '-9223372036854775808', note } }],
	])

	await expect(
		node.execute.call(context(signal, { ...request, query: '={{ $json.sql }}' }))
	).rejects.toThrow('fixed YQL')

	await expect(
		node.execute.call(
			context(signal, { ...request, parameters: { id: 9007199254740992, note } })
		)
	).rejects.toThrow('decimal string')

	await expect(
		node.execute.call(
			context(signal, {
				query: 'SELECT $day AS day',
				parameterTypes: { day: 'Date' },
				parameters: { day: '2026-03-01T23:59:59' },
			})
		)
	).rejects.toThrow('calendar date')
})

test('Database links result sets to the input and refuses partial results', async ({ signal }) => {
	let node = new YdbDatabase()
	let request = { operation: 'executeQuery', query: 'SELECT 1 AS n; SELECT 2 AS n' }

	let result = await node.execute.call(context(signal, request))

	expect(result).toEqual([
		[
			{ json: { resultSetIndex: 0, row: { n: 1 } }, pairedItem: { item: 0 } },
			{ json: { resultSetIndex: 1, row: { n: 2 } }, pairedItem: { item: 0 } },
		],
	])

	await expect(node.execute.call(context(signal, { ...request, maxRows: 1 }))).rejects.toThrow(
		'row limit'
	)
})

test('YQL projects binary, decimal, timestamp, nullable and JSON values to workflow-safe results', async ({
	signal,
}) => {
	let node = new YdbDatabase()
	let parameters = {
		bytes: 'AQI=',
		amount: '124.05',
		created: '2025-01-02T03:04:05.001234Z',
		label: null,
		data: { name: 'example' },
	}

	let request = {
		operation: 'executeQuery',
		query: 'SELECT $bytes AS bytes, $amount AS amount, $created AS created, $label AS label, $data AS data',
		parameterTypes: {
			bytes: 'String',
			amount: 'Decimal(12,2)',
			created: 'Timestamp',
			label: 'Utf8?',
			data: 'Json',
		},
		parameters,
	}

	expect(await node.execute.call(context(signal, request))).toEqual([
		[{ json: parameters, pairedItem: { item: 0 } }],
	])
})
