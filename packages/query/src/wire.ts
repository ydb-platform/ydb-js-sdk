import { QueryServiceDefinition } from '@ydbjs/api/query'
import type { Type, Value } from '@ydbjs/api/value'
import { fromYdb, toJs } from '@ydbjs/value'
export type { Metadata } from 'nice-grpc'

export interface ResultOptions {
	temporal?: boolean | undefined
}
export function queryResultOptions(options: ResultOptions): boolean {
	let temporal = options.temporal
	if (temporal !== undefined && typeof temporal !== 'boolean')
		throw new TypeError('temporal must be a boolean')
	if (temporal && !globalThis.Temporal)
		throw new Error(
			'Temporal is not available; initialize globalThis.Temporal in your application'
		)
	return temporal ?? false
}

export function decodeCell(value: Value, type: Type, options?: ResultOptions) {
	return toJs(fromYdb(value, type), options)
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

export function createObjectRow(_options: object): Record<string, unknown> {
	return Object.create(null)
}
