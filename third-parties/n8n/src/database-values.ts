import { Type_PrimitiveTypeId as Id, type Type as WireType } from '@ydbjs/api/value'
import type { Type, Value } from '@ydbjs/value'
import { Decimal, DecimalType } from '@ydbjs/value/decimal'
import { Optional } from '@ydbjs/value/optional'
import * as p from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'
import type { IDataObject } from 'n8n-workflow'

export function object(value: unknown, label: string): IDataObject {
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value)
		} catch {
			throw new TypeError(`${label} must contain valid JSON.`)
		}
	}

	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`${label} must be a JSON object.`)
	}

	return value as IDataObject
}

export function columnType(wire: WireType | undefined): string {
	let type = wire?.type

	switch (type?.case) {
		case 'optionalType':
			return columnType(type.value.item) + '?'

		case 'typeId':
			return typeToString(new p.PrimitiveType(type.value))

		case 'decimalType':
			return typeToString(new DecimalType(type.value.precision, type.value.scale))

		default:
			return type?.case ?? 'unknown'
	}
}

function text(input: unknown): string {
	if (typeof input !== 'string') {
		throw new TypeError('Expected a string.')
	}

	return input
}

function number(input: unknown, integer = false): number {
	if (integer && typeof input === 'string' && !/^-?\d+$/.test(input)) {
		throw new TypeError('Expected an integer.')
	}

	if (typeof input === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(input)) {
		input = Number(input)
	}

	if (typeof input !== 'number' || !Number.isFinite(input)) {
		throw new TypeError('Expected a finite number.')
	}

	return input
}

function integer64(input: unknown) {
	if (typeof input === 'number' && Number.isSafeInteger(input)) {
		return BigInt(input)
	}

	if (typeof input === 'string' && /^-?\d{1,20}$/.test(input)) {
		return BigInt(input)
	}

	throw new TypeError('Use a decimal string for a 64-bit integer.')
}

function date(input: unknown) {
	let day = text(input)

	if (!/^(?:[+-]\d{6}|\d{4})-\d{2}-\d{2}$/.test(day)) {
		throw new TypeError('Expected an ISO calendar date without a time.')
	}

	return Temporal.PlainDate.from(day, { overflow: 'reject' })
}

function binary(input: unknown) {
	let bytes = Buffer.from(text(input), 'base64')

	if (bytes.toString('base64') !== input) {
		throw new TypeError('Expected base64 data.')
	}

	return bytes
}

let converters: Record<string, (input: unknown) => Value> = {
	Bool: (v) => {
		if (typeof v !== 'boolean') {
			throw new TypeError('Expected a boolean.')
		}

		return new p.Bool(v)
	},

	Int8: (v) => new p.Int8(number(v, true)),
	Int16: (v) => new p.Int16(number(v, true)),
	Int32: (v) => new p.Int32(number(v, true)),
	Uint8: (v) => new p.Uint8(number(v, true)),
	Uint16: (v) => new p.Uint16(number(v, true)),
	Uint32: (v) => new p.Uint32(number(v, true)),
	Float: (v) => new p.Float(number(v)),
	Double: (v) => new p.Double(number(v)),
	Int64: (v) => new p.Int64(integer64(v)),
	Uint64: (v) => new p.Uint64(integer64(v)),
	Utf8: (v) => new p.Utf8(text(v)),
	Uuid: (v) => new p.Uuid(text(v)),
	DyNumber: (v) => new p.DyNumber(text(v)),
	String: (v) => new p.Bytes(binary(v)),
	Yson: (v) => new p.Yson(binary(v)),
	Json: (v) => new p.Json(JSON.stringify(v)),
	JsonDocument: (v) => new p.JsonDocument(JSON.stringify(v)),
	Date: (v) => new p.Date(date(v)),
	Date32: (v) => new p.Date32(date(v)),
	Datetime: (v) => new p.Datetime(Temporal.Instant.from(text(v))),
	Datetime64: (v) => new p.Datetime64(Temporal.Instant.from(text(v))),
	Timestamp: (v) => new p.Timestamp(Temporal.Instant.from(text(v))),
	Timestamp64: (v) => new p.Timestamp64(Temporal.Instant.from(text(v))),
	Interval: (v) => new p.Interval(Temporal.Duration.from(text(v))),
	Interval64: (v) => new p.Interval64(Temporal.Duration.from(text(v))),
}

export function bind(type: unknown, input: unknown): Value {
	if (typeof type !== 'string') {
		throw new TypeError('Expected a YDB type name.')
	}

	let optional = type.endsWith('?')
	let name = optional ? type.slice(0, -1) : type
	let decimal = /^Decimal\((\d+),(\d+)\)$/.exec(name)
	let decimalType = decimal && new DecimalType(Number(decimal[1]), Number(decimal[2]))

	if (!decimalType && !Object.hasOwn(converters, name)) {
		throw new TypeError(`Unsupported YDB input type ${name}.`)
	}

	if (input === null) {
		if (!optional) {
			throw new TypeError(`A required ${name} value cannot be null.`)
		}

		if (decimalType) {
			return new Optional(null, decimalType)
		}

		let id =
			Id[(name === 'JsonDocument' ? 'JSON_DOCUMENT' : name.toUpperCase()) as keyof typeof Id]

		return new Optional(null, new p.PrimitiveType(id))
	}

	let value: Value = decimalType
		? new Decimal(text(input), decimalType)
		: converters[name]!(input)

	return optional ? new Optional<Type>(value) : value
}

export function rowJson(row: Record<string, unknown>) {
	return JSON.stringify(row, function (this: Record<string, unknown>, key, value: unknown) {
		// Buffer.toJSON runs before the replacer. Use the actual field to include binary columns.
		let original = this[key]

		if (original instanceof Uint8Array) {
			return Buffer.from(original).toString('base64')
		}

		if (typeof value === 'bigint') {
			return value.toString()
		}

		if (typeof value === 'number' && !Number.isFinite(value)) {
			throw new TypeError('A non-finite query result cannot be represented in JSON.')
		}

		if (value instanceof Map) {
			return [...value]
		}

		if (value instanceof Float32Array || value instanceof Int8Array) {
			return Array.from(value)
		}

		if (
			value &&
			typeof value === 'object' &&
			'encode' in value &&
			typeof value.encode === 'function'
		) {
			throw new TypeError('Cast this result to a JSON-compatible type in YQL.')
		}

		return value
	})
}
