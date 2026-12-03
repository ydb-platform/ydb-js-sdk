import { create } from '@bufbuild/protobuf'
import { type TypedValue, TypedValueSchema, type Type as WireType } from '@ydbjs/api/value'
import { type JSValue, type Value, fromJs } from '@ydbjs/value'

export type QueryParameters = Readonly<Record<string, Value | JSValue>>

export function encodeParameters(parameters: QueryParameters): Record<string, TypedValue> {
	if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
		throw new TypeError('Query parameters must be a named object.')
	}

	let result: Record<string, TypedValue> = Object.create(null)

	for (let [key, input] of Object.entries(parameters)) {
		let name = key.startsWith('$') ? key : '$' + key

		if (!/^\$[A-Za-z_][A-Za-z_0-9]*$/.test(name)) {
			throw new TypeError(`Invalid query parameter name: ${key}`)
		}

		if (name in result) {
			throw new TypeError(`Duplicate query parameter: ${name}`)
		}

		if (input === undefined) {
			throw new TypeError(`Query parameter ${name} is undefined.`)
		}

		let value = fromJs(input)
		let wire = create(TypedValueSchema, { type: value.type.encode(), value: value.encode() })

		assertParameterType(wire.type!)

		result[name] = wire
	}

	return result
}

function assertParameterType(type: WireType): void {
	switch (type.type.case) {
		case 'taggedType':
			throw new TypeError(
				'YDB does not accept Tagged query parameters; unwrap the value and apply AsTagged in the query'
			)
		case 'optionalType':
		case 'listType':
			assertParameterType(type.type.value.item!)
			break
		case 'dictType':
			assertParameterType(type.type.value.key!)
			assertParameterType(type.type.value.payload!)
			break
		case 'tupleType':
			for (let item of type.type.value.elements) {
				assertParameterType(item)
			}
			break
		case 'structType':
			for (let item of type.type.value.members) {
				assertParameterType(item.type!)
			}
			break
		case 'variantType':
			throw new TypeError(
				'Variant query parameters are not supported; read Variant results in raw mode'
			)
		case 'pgType':
			throw new TypeError('PostgreSQL query parameters are not supported')
	}
}
