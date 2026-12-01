import { QueryServiceDefinition } from '@ydbjs/api/query'
import type { Type, Value } from '@ydbjs/api/value'
import { fromYdb, toJs } from '@ydbjs/value'
export type { Metadata } from 'nice-grpc'

export type ResultOptions = Record<never, never>
export function queryResultOptions(_options: ResultOptions): boolean {
	return false
}

export function decodeCell(value: Value, type: Type, _options?: ResultOptions) {
	return toJs(fromYdb(value, type))
}

let executeMethod = QueryServiceDefinition.executeQuery

export let encodedQueryService = {
	executeQuery: {
		...executeMethod,
		requestSerialize(parts: readonly Uint8Array[]) {
			return Buffer.concat(parts)
		},
	},
}

export let taggedRows = Symbol('v6 tagged SQL rows')
export function createObjectRow(options: object): Record<string, unknown> {
	return taggedRows in options ? {} : Object.create(null)
}
