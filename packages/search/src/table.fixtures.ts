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
import { BytesType, Utf8Type } from '@ydbjs/value/primitive'

import type { startClientServer } from '../../query/src/client.fixtures.ts'

// Controlled Query tests use legacy tables unless they explicitly provision a new one.
export function mockTables(server: Awaited<ReturnType<typeof startClientServer>>) {
	let tables = new Map<string, DescribeTableResult>()
	let legacy = create(DescribeTableResultSchema, {
		primaryKey: ['id'],
		columns: [
			{ name: 'id', type: new Utf8Type().encode() },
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
			let table = tables.get(request.path) ?? legacy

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
