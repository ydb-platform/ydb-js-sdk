import { Type_PrimitiveTypeId } from '@ydbjs/api/value'
import { toJs } from '@ydbjs/value'
import type { Primitive } from '@ydbjs/value/primitive'

// Remote executors may return wrappers from another installed copy of the value package.
export function isDriverPrimitive(value: unknown): value is Primitive {
	let wrapper = value as Partial<Primitive> | null | undefined
	return typeof wrapper?.type?.id === 'number' && typeof wrapper.encode === 'function'
}

function project<T>(id: Type_PrimitiveTypeId, convert: (wrapper: Primitive) => T) {
	return (value: T | Primitive): T => {
		return isDriverPrimitive(value) && value.type.id === id ? convert(value) : (value as T)
	}
}

function dateValue(wrapper: Primitive): Date {
	return toJs(wrapper) as Date
}

export let dateFromDriver = project(Type_PrimitiveTypeId.DATE, dateValue)
export let datetimeFromDriver = project(Type_PrimitiveTypeId.DATETIME, dateValue)
export let timestampFromDriver = project(Type_PrimitiveTypeId.TIMESTAMP, dateValue)
export let intervalFromDriver = project(Type_PrimitiveTypeId.INTERVAL, (wrapper) =>
	Number(wrapper.value)
)
