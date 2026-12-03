/// <reference lib="esnext.temporal" preserve="true" />

import { isDate } from 'node:util/types'
import { Type_PrimitiveTypeId } from '@ydbjs/api/value'
import type { Primitive } from '@ydbjs/value/primitive'

// Remote executors may return wrappers from another installed copy of the value package.
export function isDriverPrimitive(value: unknown): value is Primitive {
	let wrapper = value as Partial<Primitive> | null | undefined
	return typeof wrapper?.type?.id === 'number' && typeof wrapper.encode === 'function'
}

export function dateFromDriver(
	value: Date | Primitive | Temporal.PlainDate | Temporal.Instant
): Date {
	if (isDate(value)) return value
	if (isDriverPrimitive(value)) {
		switch (value.type.id) {
			case Type_PrimitiveTypeId.DATE:
			case Type_PrimitiveTypeId.DATE32:
				return new Date(Number(value.value) * 86_400_000)
			case Type_PrimitiveTypeId.DATETIME:
			case Type_PrimitiveTypeId.DATETIME64:
				return new Date(Number(value.value) * 1000)
			case Type_PrimitiveTypeId.TIMESTAMP:
			case Type_PrimitiveTypeId.TIMESTAMP64:
				return new Date(Number((value.value as bigint) / 1000n))
			default:
				throw new TypeError('Expected a YDB date or timestamp value')
		}
	}
	let instant =
		Object.prototype.toString.call(value) === '[object Temporal.PlainDate]'
			? (value as Temporal.PlainDate).toZonedDateTime('UTC')
			: (value as Temporal.Instant)
	// Preserve Date's truncation toward zero for instants before the epoch.
	return new Date(Number(instant.epochNanoseconds / 1_000_000n))
}
