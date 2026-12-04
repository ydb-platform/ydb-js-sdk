import {
	isBigInt64Array,
	isBigUint64Array,
	isDate,
	isFloat32Array,
	isFloat64Array,
	isMap,
	isSet,
	isUint8Array,
} from 'node:util/types'

import { TZDate, tz } from '@date-fns/tz'
import { parseISO } from 'date-fns'
import * as Ydb from '@ydbjs/api/value'

import { Dict, DictType } from './dict.js'
import { List, ListType } from './list.js'
import { Null, NullType } from './null.js'
import { Optional, OptionalType } from './optional.js'
import {
	Bool,
	Bytes,
	Datetime,
	Double,
	DoubleType,
	Float,
	FloatType,
	Int32,
	Int64,
	Int64Type,
	Primitive,
	PrimitiveType,
	Text,
	TzDatetime,
	Uint64,
	Uint64Type,
	Uuid,
} from './primitive.js'
import { Struct, StructType } from './struct.js'
import { Tuple, TupleType } from './tuple.js'
import { type Type, TypeKind } from './type.js'
import { uuidFromBigInts } from './uuid.js'
import type { Value } from './value.js'

class TypedList<T extends Value = Value> extends List<T> {
	override readonly type: ListType

	constructor(itemType: Type) {
		super()
		this.type = new ListType(itemType)
	}
}

class TypedDict extends Dict {
	override readonly type: DictType

	constructor(type: DictType) {
		super()
		this.type = type
	}
}

function numericList<N extends number | bigint, V extends Value>(
	values: Iterable<N>,
	type: Type,
	Item: new (value: N) => V
): List<V> {
	let result = new TypedList<V>(type)
	for (let value of values) result.items.push(new Item(value))
	return result
}

export type JSValue =
	| null
	| boolean
	| number
	| bigint
	| string
	| Date
	| Uint8Array
	| Float64Array
	| JSValue[]
	| Set<JSValue>
	| Map<JSValue, JSValue>
	| { [key: string]: JSValue }

// Empty containers have no values from which to infer the declared schema.
function typeFromWire(wire: Ydb.Type | undefined): Type | undefined {
	if (!wire) return undefined
	let type = wire.type
	switch (type.case) {
		case 'typeId':
			return new PrimitiveType(type.value)
		case 'nullType':
			return new NullType()
		case 'optionalType': {
			let item = typeFromWire(type.value.item)
			return item && new OptionalType(item)
		}
		case 'listType': {
			let item = typeFromWire(type.value.item)
			return item && new ListType(item)
		}
		case 'dictType': {
			let key = typeFromWire(type.value.key)
			let payload = typeFromWire(type.value.payload)
			return key && payload && new DictType(key, payload)
		}
		case 'tupleType': {
			let types = type.value.elements.map(typeFromWire)
			return types.every((item) => item !== undefined) ? new TupleType(types) : undefined
		}
		case 'structType': {
			let types = type.value.members.map((member) => typeFromWire(member.type))
			return types.every((item) => item !== undefined)
				? new StructType(
						type.value.members.map((member) => member.name),
						types,
						true
					)
				: undefined
		}
		default:
			return undefined
	}
}

function decodeOptional(wire: Ydb.Value, itemType: Ydb.Type, declaredItem?: Type): Optional<Type> {
	if (wire.value.case === 'nullFlagValue') {
		return new Optional(null, declaredItem ?? typeFromWire(itemType) ?? new NullType())
	}
	let item = wire.value.case === 'nestedValue' ? wire.value.value : wire
	return new Optional(
		itemType.type.case === 'optionalType'
			? decodeOptional(
					item,
					itemType.type.value.item!,
					declaredItem instanceof OptionalType ? declaredItem.itemType : undefined
				)
			: decodeValue(item, itemType, declaredItem)
	)
}

export function fromYdb(value: Ydb.Value, type: Ydb.Type): Value {
	return decodeValue(value, type)
}

function copyUnknownFields(value: Value, fields: NonNullable<Ydb.Value['$unknown']>): void {
	// The caller may reuse the message and its unknown-field byte views before encoding.
	value.encode().$unknown = fields.map((field) => ({
		...field,
		data: new Uint8Array(field.data),
	}))
}

function decodeValue(value: Ydb.Value, type: Ydb.Type, declared?: Type): Value {
	switch (type.type.case) {
		case 'typeId':
			let pValue: Value = new Primitive(
				type.type.value === Ydb.Type_PrimitiveTypeId.UUID
					? { ...value, value: { ...value.value } }
					: { value: value.value, high128: value.high128 },
				new PrimitiveType(type.type.value)
			)
			if (value.high128) pValue.high128 = value.high128

			if (value.$unknown) copyUnknownFields(pValue, value.$unknown)
			return pValue
		case 'listType': {
			let itemType = type.type.value.item!
			if (
				itemType.type.case === 'typeId' &&
				itemType.type.value === Ydb.Type_PrimitiveTypeId.DOUBLE
			) {
				let list = new TypedList<Double>(new DoubleType())
				for (let item of value.items) {
					if (item.value.case !== 'doubleValue')
						throw new TypeError('Expected a Double list item')
					let number = new Double(item.value.value)
					if (item.$unknown) copyUnknownFields(number, item.$unknown)
					list.items.push(number)
				}
				return list
			}
			let itemSchema = declared instanceof ListType ? declared.item : typeFromWire(itemType)
			let list = itemSchema && new TypedList(itemSchema)
			let items = list?.items ?? []
			for (let item of value.items) items.push(decodeValue(item, itemType, itemSchema))
			return list ?? new List(...items)
		}
		case 'tupleType': {
			let elements = type.type.value.elements
			return new Tuple(
				...value.items.map((item, index) =>
					decodeValue(
						item,
						elements[index]!,
						declared instanceof TupleType ? declared.elements[index] : undefined
					)
				)
			)
		}
		case 'dictType': {
			let schema = declared ?? typeFromWire(type)
			let dict = schema instanceof DictType ? new TypedDict(schema) : undefined
			let pairs: [Value, Value][] = dict?.pairs ?? []
			for (let pair of value.pairs) {
				pairs.push([
					decodeValue(pair.key!, type.type.value.key!, dict?.type.key),
					decodeValue(pair.payload!, type.type.value.payload!, dict?.type.value),
				])
			}
			return dict ?? new Dict(...pairs)
		}
		case 'structType': {
			let record: Record<string, Value> = {}
			for (let [i, item] of value.items.entries()) {
				let member = type.type.value.members[i]!
				record[member.name] = decodeValue(
					item,
					member.type!,
					declared instanceof StructType ? declared.types[i] : undefined
				)
			}
			if (declared instanceof StructType) {
				// A container's declared member order must also order the encoded cells.
				let members = new StructType(
					declared.names,
					declared.names.map((name) => record[name]!.type),
					true
				)
				return new Struct(record, members)
			}
			return new Struct(record)
		}
		case 'nullType':
			return new Null()
		case 'optionalType':
			if (value.value.case === 'nullFlagValue') {
				return new Null()
			}

			return decodeOptional(
				value,
				type.type.value.item!,
				declared instanceof OptionalType ? declared.itemType : undefined
			)
	}

	throw new Error('Unsupported value.')
}

function objectValue(native: Extract<JSValue, object>): Value | undefined {
	if ('type' in native && 'encode' in native && typeof native.encode === 'function') {
		return native as unknown as Value
	}

	if (isDate(native)) {
		return new Datetime(native)
	}

	if (native instanceof TZDate) {
		return new TzDatetime(native)
	}

	if (isUint8Array(native)) {
		return new Bytes(native)
	}

	if (isFloat32Array(native)) {
		return numericList(native, new FloatType(), Float)
	}

	if (isFloat64Array(native)) {
		return numericList(native, new DoubleType(), Double)
	}

	if (isBigInt64Array(native)) {
		return numericList(native, new Int64Type(), Int64)
	}

	if (isBigUint64Array(native)) {
		return numericList(native, new Uint64Type(), Uint64)
	}

	if (isSet(native)) {
		return new Tuple(...Array.from(native, fromJs))
	}

	if (isMap(native)) {
		let pairs: [Value, Value][] = []

		for (let [key, value] of native.entries()) {
			pairs.push([fromJs(key as JSValue), fromJs(value as JSValue)])
		}

		return new Dict(...pairs)
	}
	return undefined
}

function fromArray(inputs: JSValue[]): List {
	let values: Value[] = []
	let structs: { records: Record<string, Value>[]; fields: Map<string, Type> } | undefined
	for (let i = 0; i < inputs.length; i++) {
		let input = inputs[i]!
		if (input === null || typeof input !== 'object' || Array.isArray(input)) {
			values[i] = fromJs(input)
			continue
		}
		let known = objectValue(input)
		if (known) {
			values[i] = known
			continue
		}
		structs ??= { records: [], fields: new Map() }
		let record: Record<string, Value> = {}
		for (let key in input) {
			let field = new Optional(fromJs((input as Record<string, JSValue>)[key]!))
			if (!structs.fields.has(key)) structs.fields.set(key, field.type)
			record[key] = field
		}
		structs.records[i] = record
	}

	if (structs) {
		let type = new StructType([...structs.fields.keys()], [...structs.fields.values()])
		structs.records.forEach((record, i) => {
			values[i] = new Struct(record, type)
		})
	}
	return new List(...values)
}

/**
 * Convert a native JavaScript value into a YDB `Value`. Types are inferred from
 * the input structure.
 *
 * Note: when converting an array of plain objects (`[{}, ...]`), every struct
 * field is wrapped in `Optional`. This lets heterogeneous arrays (objects with different key sets) produce a single
 * unified struct type. As a consequence, the resulting type never matches
 * `NOT NULL` columns on the YDB side.
 *
 * If you target a schema with `NOT NULL` columns, construct values explicitly:
 *
 * ```ts
 * new List(
 *   new Struct({ key: new Text('a'), n: new Uint8(1) })
 * )
 * ```
 *
 * or build a `StructType` and pass it to `new Struct(obj, type)` to pin the
 * field types.
 */
export function fromJs(native: JSValue): Value {
	switch (typeof native) {
		case 'undefined':
			throw new Error('Cannot convert undefined to YDBValue.')
		case 'boolean':
			return new Bool(native)
		case 'number':
			return Number.isInteger(native) ? new Int32(native) : new Double(native)
		case 'bigint':
			return new Int64(native)
		case 'string':
			return new Text(native)
		case 'object': {
			if (native === null) {
				return new Null()
			}

			if (Array.isArray(native)) return fromArray(native)
			let known = objectValue(native)
			if (known) return known

			let struct: { [key: string]: Value } = {}
			for (let [k, v] of Object.entries(native)) {
				struct[k] = fromJs(v)
			}

			return new Struct(struct)
		}
	}
}

export function toJs(value: Value): JSValue {
	switch (value.type.kind) {
		case TypeKind.PRIMITIVE:
			switch ((value.type as PrimitiveType).id) {
				case Ydb.Type_PrimitiveTypeId.BOOL:
					return (value as Primitive).value as boolean
				case Ydb.Type_PrimitiveTypeId.INT8:
				case Ydb.Type_PrimitiveTypeId.INT16:
				case Ydb.Type_PrimitiveTypeId.INT32:
				case Ydb.Type_PrimitiveTypeId.UINT8:
				case Ydb.Type_PrimitiveTypeId.UINT16:
				case Ydb.Type_PrimitiveTypeId.UINT32:
				case Ydb.Type_PrimitiveTypeId.FLOAT:
				case Ydb.Type_PrimitiveTypeId.DOUBLE:
					return (value as Primitive).value as number
				case Ydb.Type_PrimitiveTypeId.INT64:
				case Ydb.Type_PrimitiveTypeId.UINT64:
					return (value as Primitive).value as bigint
				case Ydb.Type_PrimitiveTypeId.DYNUMBER:
				case Ydb.Type_PrimitiveTypeId.UTF8:
					return (value as Primitive).value as string
				case Ydb.Type_PrimitiveTypeId.JSON:
				case Ydb.Type_PrimitiveTypeId.JSON_DOCUMENT:
					return JSON.parse((value as Primitive).value as string) as JSValue
				case Ydb.Type_PrimitiveTypeId.STRING:
				case Ydb.Type_PrimitiveTypeId.YSON:
					return (value as Primitive).value as Uint8Array
				case Ydb.Type_PrimitiveTypeId.UUID:
					return uuidFromBigInts((value as Uuid).value as bigint, (value as Uuid).high128)
				case Ydb.Type_PrimitiveTypeId.DATE:
					return new Date(((value as Primitive).value as number) * 24 * 60 * 60 * 1000)
				case Ydb.Type_PrimitiveTypeId.DATETIME:
					return new Date(((value as Primitive).value as number) * 1000)
				case Ydb.Type_PrimitiveTypeId.INTERVAL:
					return Number((value as Primitive).value)
				case Ydb.Type_PrimitiveTypeId.TIMESTAMP:
					return new Date(Number(((value as Primitive).value as bigint) / 1000n))
				case Ydb.Type_PrimitiveTypeId.TZ_DATE:
				case Ydb.Type_PrimitiveTypeId.TZ_DATETIME:
				case Ydb.Type_PrimitiveTypeId.TZ_TIMESTAMP: {
					let [text, zone] = ((value as Primitive).value as string).split(',')
					return parseISO(text!, { in: tz(zone!) })
				}
			}
			break
		case TypeKind.OPTIONAL: {
			let { item } = value as Optional<Type>
			return item === null ? null : toJs(item)
		}
		case TypeKind.LIST:
		case TypeKind.TUPLE:
			return (value as List).items.map(toJs)
		case TypeKind.DICT: {
			let dict: Map<JSValue, JSValue> = new Map()

			for (let [k, v] of (value as Dict).pairs) {
				dict.set(toJs(k), toJs(v))
			}

			return dict
		}
		case TypeKind.STRUCT: {
			let struct: { [key: string]: JSValue } = {}

			for (let i = 0; i < (value as Struct).type.names.length; i++) {
				struct[(value as Struct).type.names[i]!] = toJs((value as Struct).items[i]!)
			}

			return struct
		}
		case TypeKind.NULL:
			return null
	}

	throw new Error('Unsupported value.')
}
export * from './type.js'
export * from './value.js'
