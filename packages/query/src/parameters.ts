import { clone, create } from '@bufbuild/protobuf'
import {
	type TypedValue,
	TypedValueSchema,
	type Type as WireType,
	type Value as WireValue,
} from '@ydbjs/api/value'
import { type JSValue, type Value, fromJs } from '@ydbjs/value'

export type QueryParameters = Readonly<Record<string, Value | JSValue>>

export function encodeParameters(parameters: QueryParameters): Record<string, TypedValue> {
	if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters))
		throw new TypeError('Query parameters must be a named object.')
	let encoded: Record<string, TypedValue> = Object.create(null)
	for (let [key, input] of Object.entries(parameters)) {
		let name = key.startsWith('$') ? key : '$' + key
		if (!/^\$[A-Za-z_][A-Za-z_0-9]*$/.test(name))
			throw new TypeError(`Invalid query parameter name: ${key}`)
		if (name in encoded) throw new TypeError(`Duplicate query parameter: ${name}`)
		if (input === undefined) throw new TypeError(`Query parameter ${name} is undefined.`)
		let value =
			input !== null &&
			typeof input === 'object' &&
			'encode' in input &&
			typeof input.encode === 'function'
				? (input as Value)
				: fromJs(input as JSValue)
		let snapshot = clone(
			TypedValueSchema,
			create(TypedValueSchema, {
				type: value.type.encode(),
				value: value.encode(),
			})
		)
		assertParameterType(snapshot.type!)
		copyBuffers(snapshot.value!)
		encoded[name] = snapshot
	}
	return encoded
}

function copyBuffers(value: WireValue): void {
	// Protobuf clone uses .slice(); Buffer overrides it with a shared-memory view.
	if (value.value.case === 'bytesValue' && Buffer.isBuffer(value.value.value))
		value.value.value = new Uint8Array(value.value.value)
	if (value.value.case === 'nestedValue') copyBuffers(value.value.value)
	for (let item of value.items) copyBuffers(item)
	for (let pair of value.pairs) {
		if (pair.key) copyBuffers(pair.key)
		if (pair.payload) copyBuffers(pair.payload)
	}
}

function assertParameterType(type: WireType): void {
	switch (type.type.case) {
		case 'optionalType':
		case 'listType':
			assertParameterType(type.type.value.item!)
			break
		case 'dictType':
			assertParameterType(type.type.value.key!)
			assertParameterType(type.type.value.payload!)
			break
		case 'tupleType':
			for (let item of type.type.value.elements) assertParameterType(item)
			break
		case 'structType':
			for (let item of type.type.value.members) assertParameterType(item.type!)
			break
		case 'variantType':
			throw new TypeError(
				'Variant query parameters are not supported; read Variant results in raw mode'
			)
	}
}
