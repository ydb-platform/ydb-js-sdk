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
import { BytesType, type PrimitiveType, Uint32Type, Utf8Type } from '@ydbjs/value/primitive'

import type { startClientServer } from '../../query/src/client.fixtures.ts'

// The fixture can represent a table supplied by the app or a model-bound vector table.
export function mockTables(
	server: Awaited<ReturnType<typeof startClientServer>>,
	model?: string,
	primaryKey: string[] = ['id'],
	keyType: PrimitiveType = new Utf8Type()
) {
	let tables = new Map<string, DescribeTableResult>()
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
			{ name: 'embedding', type: new BytesType().encode() },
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
