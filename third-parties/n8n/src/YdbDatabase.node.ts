import { QueryClient } from '@ydbjs/query'
import type {
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'
import { object } from './database-values.js'
import {
	describe,
	executeQuery,
	limit,
	listTables,
	maxRowsField,
	queryFields,
	select,
	statement,
	write,
} from './database.js'

let writes = ['insert', 'update', 'delete', 'upsert', 'bulkUpsert']

export class YdbDatabase implements INodeType {
	methods = {
		...ydbMethods,
		loadOptions: {
			async getColumns(this: ILoadOptionsFunctions) {
				let table = this.getCurrentNodeParameter('table')

				if (typeof table !== 'string' || !table) {
					return []
				}

				let signal = AbortSignal.timeout(10000)
				using driver = await connect(this, signal)
				await using client = new QueryClient(driver)

				let schema = await describe(client, table, signal)

				return Object.entries(schema.columns).map(([name, type]) => ({
					name,
					value: name,
					description: type,
				}))
			},
		},
	}

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/database.svg',
		name: 'ydbDatabase',
		displayName: 'YDB Database',
		group: ['transform'],
		description: 'Run parameterized YQL, inspect schemas and read or change YDB rows',
		defaults: { name: 'YDB Database' },
		inputs: ['main'],
		outputs: ['main'],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'executeQuery',
				options: [
					{ name: 'Bulk Upsert', value: 'bulkUpsert' },
					{ name: 'Delete', value: 'delete' },
					{ name: 'Describe Table', value: 'describeTable' },
					{ name: 'Execute Query', value: 'executeQuery' },
					{ name: 'Insert', value: 'insert' },
					{ name: 'List Tables', value: 'listTables' },
					{ name: 'Select', value: 'select' },
					{ name: 'Update', value: 'update' },
					{ name: 'Upsert', value: 'upsert' },
				],
			},
			...queryFields.map((field) =>
				Object.assign({}, field, {
					displayOptions: { show: { operation: ['executeQuery'] } },
				})
			),
			{
				displayName: 'Directory',
				name: 'directory',
				type: 'string',
				default: '',
				noDataExpression: true,
				description: 'Leave blank to list tables in the database root',
				displayOptions: { show: { operation: ['listTables'] } },
			},
			{
				displayName: 'Table Path',
				name: 'table',
				type: 'string',
				default: '',
				noDataExpression: true,
				required: true,
				displayOptions: { show: { operation: ['describeTable', 'select', ...writes] } },
			},
			{
				displayName: 'Columns',
				name: 'columns',
				type: 'multiOptions',
				default: [],
				description: 'Leave empty to return all columns',
				typeOptions: { loadOptionsMethod: 'getColumns', loadOptionsDependsOn: ['table'] },
				displayOptions: { show: { operation: ['select'] } },
			},
			{
				displayName: 'Match Columns',
				name: 'filters',
				type: 'json',
				default: '{}',
				description: 'Match all column values. Use null to test for SQL NULL.',
				placeholder: '{"id":"123"}',
				displayOptions: { show: { operation: ['select'] } },
			},
			{
				...maxRowsField,
				displayOptions: { show: { operation: ['executeQuery', 'select'] } },
			},
			{
				displayName: 'Row',
				name: 'data',
				type: 'json',
				default: '={{ $json }}',
				required: true,
				description:
					'Map column names to values. Include all primary key columns. For Delete, supply only the key.',
				displayOptions: { show: { operation: writes } },
			},
			{
				displayName: 'Batch Size',
				name: 'batchSize',
				type: 'number',
				default: 100,
				noDataExpression: true,
				typeOptions: { minValue: 1, maxValue: 1000 },
				displayOptions: { show: { operation: ['bulkUpsert'] } },
			},
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let count = this.getInputData().length

		if (!count) {
			return [[]]
		}

		let operation = this.getNodeParameter('operation', 0) as string

		using linked = linkOperation(this)
		let { signal } = linked

		using driver = await connect(this, signal)
		await using client = new QueryClient(driver)

		if (operation === 'listTables') {
			let tables = await listTables(
				client,
				this.getNodeParameter('directory', 0, '') as string,
				signal
			)

			return [tables.map((json) => ({ json, pairedItem: { item: 0 } }))]
		}

		let schema =
			operation === 'executeQuery'
				? undefined
				: await describe(client, this.getNodeParameter('table', 0) as string, signal)

		if (schema && operation === 'describeTable') {
			return [[{ json: schema, pairedItem: { item: 0 } }]]
		}

		if (schema && operation !== 'select') {
			return [await write(this, client, schema, operation, count, signal)]
		}

		let maxRows = limit(this.getNodeParameter('maxRows', 0), 10000)
		let output: INodeExecutionData[] = []
		let bytes = 0

		for (let index = 0; index < count; index++) {
			if (output.length === 10_000) {
				throw new RangeError(
					'Node output exceeds 10,000 rows. Split the input into smaller batches.'
				)
			}

			let request = schema
				? select(
						schema,
						this.getNodeParameter('columns', index, []) as string[],
						object(this.getNodeParameter('filters', index, '{}'), 'Match Columns'),
						maxRows
					)
				: statement(this, index)

			// A query may depend on the previous item's committed write.
			// oxlint-disable-next-line no-await-in-loop
			let result = await executeQuery(
				client,
				request,
				Math.min(maxRows, 10000 - output.length),
				signal,
				false,
				bytes
			)

			bytes = result.bytes

			for (let json of result.rows) {
				output.push({ json, pairedItem: { item: index } })
			}
		}

		return [output]
	}
}
