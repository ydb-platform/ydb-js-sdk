import { QueryServiceDefinition } from '@ydbjs/api/query'
import type { Type, Value } from '@ydbjs/api/value'
import { fromYdb, toJs } from '@ydbjs/value'
import type { ServiceDefinition } from '@ydbjs/grpc'
export type { Metadata } from '@ydbjs/grpc'

export function decodeCell(value: Value, type: Type) {
	return toJs(fromYdb(value, type))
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
