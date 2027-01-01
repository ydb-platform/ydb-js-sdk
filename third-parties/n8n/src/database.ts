import { anyUnpack } from '@bufbuild/protobuf/wkt'
import {
	type Operation,
	OperationParams_OperationMode,
	StatusIds_StatusCode as Status,
} from '@ydbjs/api/operation'
import { Entry_Type, ListDirectoryResultSchema, SchemeServiceDefinition } from '@ydbjs/api/scheme'
import { DescribeTableResultSchema, TableServiceDefinition } from '@ydbjs/api/table'
import { YDBError } from '@ydbjs/error'
import { type QueryClient, identifier } from '@ydbjs/query'
import type { Value } from '@ydbjs/value'
import { List } from '@ydbjs/value/list'
import { typeToString } from '@ydbjs/value/print'
import { Struct } from '@ydbjs/value/struct'
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow'

import { bind, columnType, object, rowJson } from './database-values.js'

let operationParams = { operationMode: OperationParams_OperationMode.SYNC }
let maxResultBytes = 8 * 1024 * 1024
let maxBatchBytes = 4 * 1024 * 1024

function checked(operation?: Operation) {
	if (!operation?.ready) {
		throw new Error('YDB did not confirm completion of the schema operation.')
	}

	if (operation.status !== Status.SUCCESS) {
		throw new YDBError(operation.status, operation.issues)
	}

	if (!operation.result) {
		throw new Error('Expected a schema result.')
	}

	return operation.result
}

function path(client: QueryClient, value: string) {
	if (value.startsWith('/')) {
		return value
	}

	return value ? client.driver.database.replace(/\/$/, '') + '/' + value : client.driver.database
}

export async function listTables(client: QueryClient, directory: string, signal: AbortSignal) {
	let rpc = client.driver.createClient(SchemeServiceDefinition)
	let { operation } = await rpc.listDirectory(
		{ path: path(client, directory), operationParams },
		{ signal }
	)

	let listing = anyUnpack(checked(operation), ListDirectoryResultSchema)

	if (!listing) {
		throw new Error('Expected a YDB directory listing.')
	}

	return listing.children
		.filter(
			(entry) => entry.type === Entry_Type.TABLE || entry.type === Entry_Type.COLUMN_TABLE
		)
		.map((entry) => ({ name: entry.name, type: Entry_Type[entry.type] }))
}

export async function describe(client: QueryClient, table: string, signal: AbortSignal) {
	if (!table.trim()) {
		throw new TypeError('Enter a table name.')
	}

	return client.retrySession({ signal, idempotent: true }, async (session, attempt) => {
		let rpc = client.driver.createClient(TableServiceDefinition, session.nodeId)
		let { operation } = await rpc.describeTable(
			{ path: path(client, table), sessionId: session.sessionId, operationParams },
			{ signal: attempt }
		)

		let result = anyUnpack(checked(operation), DescribeTableResultSchema)

		if (!result) {
			throw new Error('Expected a YDB table description.')
		}

		return {
			table,
			primaryKey: result.primaryKey,
			columns: Object.fromEntries(result.columns.map((c) => [c.name, columnType(c.type)])),
			indexes: result.indexes.map((index) => ({
				name: index.name,
				columns: index.indexColumns,
			})),
		}
	})
}

type Schema = Awaited<ReturnType<typeof describe>>

export function limit(value: unknown, maximum: number) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
		throw new RangeError(`Expected an integer between 1 and ${maximum}.`)
	}

	return value
}

export let queryFields: INodeProperties[] = [
	{
		displayName: 'Query',
		name: 'query',
		type: 'string',
		typeOptions: { rows: 5 },
		noDataExpression: true,
		required: true,
		default: '',
		placeholder: 'SELECT * FROM products WHERE id = $id LIMIT 1',
	},
	{
		displayName: 'Parameter Types',
		name: 'parameterTypes',
		type: 'json',
		noDataExpression: true,
		default: '{}',
		description: 'Map parameter names without $ to YDB types. Append ? for nullable values.',
		placeholder: '{"id":"Uint64"}',
	},
	{
		displayName: 'Parameters',
		name: 'parameters',
		type: 'json',
		default: '{}',
		placeholder: '={{ {id: $json.id} }}',
	},
]

export let maxRowsField: INodeProperties = {
	displayName: 'Maximum Result Rows',
	name: 'maxRows',
	type: 'number',
	default: 100,
	noDataExpression: true,
	typeOptions: { minValue: 1, maxValue: 10000 },
}

export function statement(ctx: IExecuteFunctions, index: number) {
	// Read literal YQL from the workflow. Only parameter values may come from expressions or $fromAI.
	let { query, parameterTypes = '{}' } = ctx.getNode().parameters

	if (typeof query !== 'string' || !query.trim() || query.startsWith('=')) {
		throw new TypeError('Enter a fixed YQL query and bind dynamic values in Parameters.')
	}

	let types = object(parameterTypes, 'Parameter Types')
	let input = object(ctx.getNodeParameter('parameters', index, '{}'), 'Parameters')
	let parameters: Record<string, Value> = Object.create(null)

	for (let [name, type] of Object.entries(types)) {
		if (!Object.hasOwn(input, name)) {
			throw new TypeError(`Missing query parameter ${name}.`)
		}

		parameters[name] = bind(type, input[name])
	}

	if (Object.keys(input).length !== Object.keys(types).length) {
		throw new TypeError('Specify a type for every query parameter.')
	}

	return { query, parameters }
}

function column(schema: Schema, name: string) {
	if (!Object.hasOwn(schema.columns, name)) {
		throw new TypeError(`Unknown table column ${name}.`)
	}

	return schema.columns[name]!
}

export function select(schema: Schema, names: string[], filters: IDataObject, maxRows: number) {
	for (let name of names) {
		column(schema, name)
	}

	if (new Set(names).size !== names.length) {
		throw new TypeError('Select each column once.')
	}

	let columns = names.length ? names.map(identifier).join(', ') : '*'
	let parameters: Record<string, Value> = Object.create(null)

	let conditions = Object.entries(filters).map(([name, value], index) => {
		let type = column(schema, name)

		if (value === null) {
			return `${identifier(name)} IS NULL`
		}

		let param = 'v' + index
		parameters[param] = bind(type, value)

		return `${identifier(name)} = $${param}`
	})

	let where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
	let declarations = Object.entries(parameters)
		.map(([name, value]) => `DECLARE $${name} AS ${typeToString(value.type)}; `)
		.join('')

	let query = `${declarations}SELECT ${columns} FROM ${identifier(schema.table)}${where} LIMIT ${maxRows}`

	return { query, parameters }
}

export function executeQuery(
	client: QueryClient,
	request: ReturnType<typeof statement>,
	maxRows: number,
	signal: AbortSignal,
	readOnly = false,
	usedBytes = 0
) {
	return client.retrySession({ signal }, async (session) => {
		let stream = session.stream(request.query, request.parameters, {
			isolation: readOnly ? 'snapshotReadOnly' : 'implicit',
			responsePartLimitBytes: 256 * 1024,
		})

		let rows: IDataObject[] = []
		let bytes = usedBytes
		let sets = 0

		for await (let part of stream) {
			if (part.truncated || rows.length + part.rows.length > maxRows) {
				throw new RangeError(
					'YDB result exceeds the row limit or was truncated. Reduce the result in YQL.'
				)
			}

			if (part.resultSetIndex > 0 && sets < 2) {
				rows = rows.map((row) => ({ resultSetIndex: 0, row }))
			}

			sets = Math.max(sets, part.resultSetIndex + 1)

			for (let row of part.rows) {
				let encoded = rowJson(row)
				bytes += Buffer.byteLength(encoded)

				if (bytes > maxResultBytes) {
					throw new RangeError('The query result exceeds 8 MiB.')
				}

				let json: IDataObject = JSON.parse(encoded)
				rows.push(sets > 1 ? { resultSetIndex: part.resultSetIndex, row: json } : json)
			}
		}

		if (!sets && !readOnly) {
			rows.push({ acknowledged: true })
		}

		return { rows, bytes }
	})
}

function writeRow(schema: Schema, operation: string, input: IDataObject) {
	let keys = schema.primaryKey

	if (!keys.length || keys.some((k) => !Object.hasOwn(input, k))) {
		throw new TypeError('Supply every primary key column.')
	}

	let names = Object.keys(input)

	if (operation === 'delete' && names.length !== keys.length) {
		throw new TypeError('Delete expects only primary key columns.')
	}

	if (operation === 'update' && names.length === keys.length) {
		throw new TypeError('Supply at least one column to update.')
	}

	let fields: Record<string, Value> = Object.create(null)

	for (let name of names) {
		fields[name] = bind(column(schema, name), input[name])
	}

	return new Struct(fields)
}

export async function write(
	ctx: IExecuteFunctions,
	client: QueryClient,
	schema: Schema,
	operation: string,
	itemCount: number,
	signal: AbortSignal
) {
	let table = identifier(schema.table)
	let target: string

	switch (operation) {
		case 'insert':
			target = `INSERT INTO ${table}`
			break

		case 'update':
			target = `UPDATE ${table} ON`
			break

		case 'delete':
			target = `DELETE FROM ${table} ON`
			break

		case 'upsert':
		case 'bulkUpsert':
			target = `UPSERT INTO ${table}`
			break

		default:
			throw new Error('Unknown YDB Database operation.')
	}

	let batchSize =
		operation === 'bulkUpsert' ? limit(ctx.getNodeParameter('batchSize', 0), 1000) : 1

	let output: INodeExecutionData[] = []
	let acknowledged = 0
	let batch: Struct[] = []
	let bytes = 0

	async function flush() {
		let rows = new List(...batch)

		// DECLARE is required without implicit parameter types. YQL type names can also be columns.
		let fields = Array.from(
			batch[0]!.type,
			([name, type]) => `${identifier(name)}:${typeToString(type)}`
		)
		let query = `DECLARE $rows AS List<Struct<${fields.join(',')}>>; ${target} SELECT * FROM AS_TABLE($rows)`

		await client.retrySession({ signal }, (session) => session.execute(query, { rows }))

		output.push({
			json: { acknowledged: batch.length },
			pairedItem: batch.map((_, i) => ({ item: acknowledged + i })),
		})

		acknowledged += batch.length
		batch = []
		bytes = 0
	}

	try {
		// Each acknowledged batch advances the input cursor. Do not launch later batches on failure.
		/* oxlint-disable no-await-in-loop */
		for (let i = 0; i < itemCount; i++) {
			signal.throwIfAborted()

			let data = object(ctx.getNodeParameter('data', i), 'Data')
			let size = Buffer.byteLength(JSON.stringify(data))

			if (size > maxBatchBytes) {
				throw new RangeError('A row exceeds the 4 MiB input budget.')
			}

			let first = batch[0]

			// A missing field must stay absent from the UPSERT projection. Null explicitly clears it.
			if (
				first &&
				(bytes + size > maxBatchBytes ||
					first.type.names.length !== Object.keys(data).length ||
					first.type.names.some((name) => !Object.hasOwn(data, name)))
			) {
				await flush()
			}

			batch.push(writeRow(schema, operation, data))
			bytes += size

			if (batch.length === batchSize) {
				await flush()
			}
		}
		/* oxlint-enable no-await-in-loop */

		if (batch.length) {
			await flush()
		}
	} catch (error) {
		throw new Error(
			`${acknowledged} of ${itemCount} input items acknowledged. Check the last batch before retrying. ${error instanceof Error ? error.message : 'Write failed.'}`,
			{ cause: error }
		)
	}

	return output
}
