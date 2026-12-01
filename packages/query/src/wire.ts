import { QueryServiceDefinition } from '@ydbjs/api/query'
import type { Type, Value } from '@ydbjs/api/value'
import { fromYdb, toJs } from '@ydbjs/value'
import type { ServiceDefinition } from '@ydbjs/grpc'
export type { Metadata } from '@ydbjs/grpc'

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
		path: executeMethod.path,
		requestStream: executeMethod.requestStream,
		responseStream: executeMethod.responseStream,
		responseDeserialize: executeMethod.responseDeserialize,
		requestSerialize(parts: readonly Uint8Array[]) {
			return parts
		},
	},
} satisfies ServiceDefinition

export function createObjectRow(_options: object): Record<string, unknown> {
	return Object.create(null)
}
