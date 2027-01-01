import { create } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import {
	CreateTableResponseSchema,
	DescribeTableResponseSchema,
	type DescribeTableResult,
	DescribeTableResultSchema,
	TableServiceDefinition,
} from '@ydbjs/api/table'
import {
	BytesType,
	JsonType,
	type PrimitiveType,
	Uint32Type,
	Utf8Type,
} from '@ydbjs/value/primitive'

import type { startClientServer } from '../../query/src/client.fixtures.ts'

// The fixture can represent a table supplied by the app or a model-bound vector table.
export function mockTables(
	server: Awaited<ReturnType<typeof startClientServer>>,
	model?: string,
	primaryKey: string[] = ['id'],
	keyType: PrimitiveType = new Utf8Type()
) {
	let tables = new Map<string, DescribeTableResult>()
	let passages = primaryKey.includes('documentId')
	let fields = passages
		? { version: new Utf8Type(), chunkCount: new Uint32Type(), text: new Utf8Type() }
		: {
				body: new Utf8Type(),
				document: new Utf8Type(),
				language: new Utf8Type(),
				source: new Utf8Type(),
				author: new Utf8Type(),
				year: new Uint32Type(),
			}

	let existing = create(DescribeTableResultSchema, {
		attributes:
			model === undefined
				? {}
				: {
						ydbjs_vectors_v1: JSON.stringify({
							fields: { embedding: { type: 'float', dimensions: 2, model } },
						}),
					},
		primaryKey,
		columns: [
			...primaryKey.map((name) => ({
				name,
				type: name === 'chunkIndex' ? new Uint32Type().encode() : keyType.encode(),
			})),
			...Object.entries(fields).map(([name, type]) => ({ name, type: type.encode() })),
			{ name: 'metadata', type: new JsonType().encode() },
			...(!passages || model ? [{ name: 'embedding', type: new BytesType().encode() }] : []),
		],
	})

	server.server.add(TableServiceDefinition, {
		createTable(request) {
			if (tables.has(request.path)) {
				return create(CreateTableResponseSchema, {
					operation: { ready: true, status: Status.ALREADY_EXISTS },
				})
			}

			tables.set(
				request.path,
				create(DescribeTableResultSchema, {
					columns: request.columns,
					primaryKey: request.primaryKey,
					attributes: request.attributes,
				})
			)

			return create(CreateTableResponseSchema, {
				operation: { ready: true, status: Status.SUCCESS },
			})
		},

		describeTable(request) {
			let table = tables.get(request.path) ?? existing

			return create(DescribeTableResponseSchema, {
				operation: {
					ready: true,
					status: Status.SUCCESS,
					result: anyPack(DescribeTableResultSchema, table),
				},
			})
		},
	})

	return tables
}
