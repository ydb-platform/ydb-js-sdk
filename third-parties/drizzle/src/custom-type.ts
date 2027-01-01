/// <reference lib="esnext.temporal" preserve="true" />

import { isPromise } from 'node:util/types'
import { isSQLWrapper } from 'drizzle-orm'
import * as columns from './columns.js'
import { decimal } from './decimal.js'
import { date, date32, datetime, datetime64, timestamp, timestamp64 } from './temporal-modes.js'

// Resolve physical types to built-in codecs before any type name reaches DDL.
type PhysicalColumn<Data> = { readonly _: { data: Data } }
type Factory<Data> = (name?: string) => PhysicalColumn<Data>

function scalarTypes<T extends Record<string, Factory<unknown>>>(
	types: T
): {
	[K in keyof T]: Factory<ReturnType<T[K]>['_']['data']>
} {
	return types
}

let storage = scalarTypes({
	Bool: columns.boolean,
	Int8: columns.int8,
	Int16: columns.int16,
	Int32: columns.int32,
	Int64: columns.int64,
	Uint8: columns.uint8,
	Uint16: columns.uint16,
	Uint32: columns.uint32,
	Uint64: columns.uint64,
	Float: columns.float,
	Double: columns.double,
	DyNumber: columns.dyNumber,
	Utf8: columns.text,
	String: columns.bytes,
	Uuid: columns.uuid,
	Json: columns.json<columns.JsonValue>,
	JsonDocument: columns.jsonDocument<columns.JsonValue>,
	Yson: columns.yson,
	Date: date,
	Date32: date32,
	Datetime: datetime,
	Datetime64: datetime64,
	Timestamp: timestamp,
	Timestamp64: timestamp64,
	Interval: columns.interval,
	Interval64: columns.interval64,
	TzDate: columns.tzDate,
	TzDate32: columns.tzDate32,
	TzDatetime: columns.tzDatetime,
	TzDatetime64: columns.tzDatetime64,
	TzTimestamp: columns.tzTimestamp,
	TzTimestamp64: columns.tzTimestamp64,
})

function physical(type: string, name?: string) {
	if (typeof type === 'string') {
		if (Object.hasOwn(storage, type)) return storage[type as keyof typeof storage](name)
		let parts = /^Decimal\((\d+), *(\d+)\)$/u.exec(type)
		if (parts)
			return decimal(name ?? '', { precision: Number(parts[1]), scale: Number(parts[2]) })
	}
	throw new TypeError('Expected a supported YDB scalar type or Decimal(precision, scale)')
}

export interface YdbCustomTypeValues {
	data: unknown
	driverData?: unknown
	config?: object
	configRequired?: boolean
}

type DriverData<T extends YdbCustomTypeValues> = T extends { driverData: infer D } ? D : T['data']

type PhysicalType<Data> =
	| {
			[K in keyof typeof storage]: unknown extends Data
				? K
				: [Data] extends [ReturnType<(typeof storage)[K]>['_']['data']]
					? K
					: never
	  }[keyof typeof storage]
	| ([Data] extends [string] ? `Decimal(${number},${number})` : never)

type Encode<T extends YdbCustomTypeValues> = (input: T['data']) => DriverData<T>
type Decode<T extends YdbCustomTypeValues> = (value: DriverData<T>) => T['data']

export type YdbCustomTypeParams<T extends YdbCustomTypeValues> = {
	dataType: (
		config: T['config'] | (T['configRequired'] extends true ? never : undefined)
	) => PhysicalType<DriverData<T>>
} & ([T['data']] extends [DriverData<T>] ? { toDriver?: Encode<T> } : { toDriver: Encode<T> }) &
	([DriverData<T>] extends [T['data']] ? { fromDriver?: Decode<T> } : { fromDriver: Decode<T> })

function checked<T>(value: T) {
	if (isPromise(value)) {
		void value.catch(() => {})
		throw new TypeError('Expected a synchronous custom type codec')
	}
	if (value == null || isSQLWrapper(value))
		throw new TypeError('Expected a non-null data value from a custom type codec')
	return value
}

/** Map application values to a built-in YDB column's native JS representation, before wire encoding. */
export function customType<T extends YdbCustomTypeValues>(params: YdbCustomTypeParams<T>) {
	let { dataType, toDriver, fromDriver } = params
	if (
		typeof dataType !== 'function' ||
		(toDriver !== undefined && typeof toDriver !== 'function') ||
		(fromDriver !== undefined && typeof fromDriver !== 'function')
	) {
		throw new TypeError('Expected functions for dataType and any supplied custom type codecs')
	}
	let codec = Object.freeze({
		encode: toDriver && ((input: T['data']) => checked(toDriver(input))),
		decode: fromDriver && ((input: unknown) => checked(fromDriver(input as DriverData<T>))),
	})
	type Args = T extends { config: object }
		? T['configRequired'] extends true
			? [config: T['config']] | [name: string, config: T['config']]
			: [config?: T['config']] | [name: string, config?: T['config']]
		: [name?: string]
	return (...args: Args) => {
		let [first, second]: [first?: string | object, second?: object] = args
		let name = typeof first === 'string' ? first : undefined
		let config = typeof first === 'string' ? second : first
		if (
			config !== undefined &&
			(!config || typeof config !== 'object' || Array.isArray(config))
		) {
			throw new TypeError('Expected a custom column configuration object')
		}
		let base = physical(checked(dataType(config as T['config'])), name)
		return columns.mappedColumn<T['data']>(base, codec)
	}
}
