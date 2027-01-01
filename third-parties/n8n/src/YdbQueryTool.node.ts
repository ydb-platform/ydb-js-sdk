import { QueryClient } from '@ydbjs/query'
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'
import { executeQuery, limit, maxRowsField, queryFields, statement } from './database.js'

export class YdbQueryTool implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/query-tool.svg',
		name: 'ydbQueryTool',
		displayName: 'YDB Query Tool',
		group: ['transform'],
		description: 'Look up data with a fixed read-only YQL query',
		defaults: { name: 'YDB Query Tool' },
		inputs: [],
		outputs: ['ai_tool'],
		properties: [
			{
				displayName: 'Description',
				name: 'toolDescription',
				type: 'string',
				required: true,
				default: 'Look up records by key',
				noDataExpression: true,
			},
			...queryFields,
			maxRowsField,
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let request = statement(this, 0)
		let maxRows = limit(this.getNode().parameters.maxRows ?? maxRowsField.default, 10000)

		using linked = linkOperation(this)
		let { signal } = linked

		using driver = await connect(this, signal)
		await using client = new QueryClient(driver)

		let { rows } = await executeQuery(client, request, maxRows, signal, true)

		return [rows.map((json) => ({ json }))]
	}
}
