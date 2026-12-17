import type { Type, Value } from '@ydbjs/value'
import { List, ListType } from '@ydbjs/value/list'
import { Optional, OptionalType } from '@ydbjs/value/optional'
import {
	Bool,
	Double,
	Int32,
	Int64,
	Json,
	Primitive,
	Uint32,
	Uint64,
	Utf8,
} from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'
import { Struct } from '@ydbjs/value/struct'
import { BitVector, Float32Vector } from '@ydbjs/value/vector'

import { type Schema, object } from './schema.js'
import type { VectorField } from './types.js'

export function json(value: unknown) {
	return JSON.stringify(value, (_key, entry: unknown) => {
		if (
			entry === undefined ||
			typeof entry === 'function' ||
			typeof entry === 'symbol' ||
			typeof entry === 'bigint' ||
			(typeof entry === 'number' && !Number.isFinite(entry))
		) {
			throw new TypeError('Expected JSON data')
		}
		if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
			object(entry, 'JSON value')
		}
		return entry
	})
}

export function scalar(type: Type, input: unknown): Primitive {
	if (input instanceof Primitive) {
		if (input.type.id !== type.encode().type.value) {
			throw new TypeError(`Expected ${typeToString(type)}`)
		}
		let value = input.encode().value.value
		if (typeToString(type) === 'Json') {
			JSON.parse(value as string)
			return new Json(value as string)
		}
		input = value
	}
	switch (typeToString(type)) {
		case 'Utf8':
			return new Utf8(input as string)
		case 'Uint64':
			return new Uint64(input as bigint)
		case 'Int64':
			return new Int64(input as bigint)
		case 'Uint32':
			return new Uint32(input as number)
		case 'Int32':
			return new Int32(input as number)
		case 'Bool':
			return new Bool(input as boolean)
		case 'Double':
			if (!Number.isFinite(input)) {
				throw new TypeError('Expected a finite Double')
			}
			return new Double(input as number)
		case 'Json':
			return new Json(json(input))
		default:
			throw new TypeError(`Unsupported field type ${typeToString(type)}`)
	}
}

export function vector(field: VectorField, input: unknown, cosine: boolean) {
	let Codec = field.vector
	let packed: InstanceType<typeof Codec>
	if (input instanceof Codec) {
		if (input.dimension !== field.dimensions) {
			throw new RangeError(`Expected ${field.dimensions} coordinates`)
		}
		// fromBytes borrows its buffer. A retry must see the same bytes even if the caller reuses it.
		packed = Codec.fromBytes(new Uint8Array(input.value))
	} else {
		if (!Array.isArray(input) && !ArrayBuffer.isView(input)) {
			throw new TypeError('Expected vector coordinates or a matching vector Value')
		}
		if (!('length' in input) || input.length !== field.dimensions) {
			throw new RangeError(`Expected ${field.dimensions} coordinates`)
		}
		packed = new Codec(input as ArrayLike<number>)
	}
	let nonzero = false
	let bytes = packed.value
	if (packed instanceof Float32Vector) {
		let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
		for (let i = 0; i < packed.dimension; i++) {
			let x = view.getFloat32(i * 4, true)
			if (!Number.isFinite(x)) {
				throw new RangeError(`Vector coordinate ${i} must be finite`)
			}
			if (x !== 0) {
				nonzero = true
			}
		}
	} else if (cosine) {
		let end = bytes.length - (packed instanceof BitVector ? 2 : 1)
		for (let i = 0; i < end; i++) {
			if (bytes[i] !== 0) {
				nonzero = true
				break
			}
		}
	}
	if (cosine && !nonzero) {
		throw new RangeError('Cosine search requires a nonzero vector')
	}
	return packed
}

export function encodeRow(schema: Schema, input: unknown) {
	object(input, 'record')
	let result: Record<string, Value> = Object.create(null)
	for (let name of Object.keys(input)) {
		if (!schema.columns.has(name)) {
			throw new TypeError(`Unknown record field "${name}"`)
		}
	}
	for (let [name, type] of schema.columns) {
		if (!Object.hasOwn(input, name) || input[name] === undefined) {
			throw new TypeError(`Missing field "${name}"`)
		}
		let value = input[name]
		let field = schema.vectors.get(name)
		try {
			if (field) {
				result[name] = vector(field, value, schema.cosine.has(name))
			} else if (type instanceof OptionalType) {
				result[name] = new Optional(
					value === null ? null : scalar(type.itemType, value),
					type.itemType
				)
			} else {
				result[name] = scalar(type, value)
			}
		} catch (cause) {
			throw new TypeError(
				`Invalid field "${name}": ${cause instanceof Error ? cause.message : 'invalid value'}`,
				{ cause }
			)
		}
	}
	return new Struct(result, schema.row)
}

// Bound retained payload, independently of server-specific transaction and message limits.
export let maxBatchBytes = 8 * 1024 * 1024
export class Batch {
	#schema: Schema
	#ids = new Set<unknown>()
	#bytes = 0
	rows: Struct[] = []
	constructor(schema: Schema) {
		this.#schema = schema
	}
	append(row: Struct) {
		let bytes = 0
		for (let item of row.items) {
			let value = (
				item instanceof Optional ? (item.item as Primitive | null) : (item as Primitive)
			)?.value
			bytes +=
				16 +
				(typeof value === 'string'
					? Buffer.byteLength(value)
					: value instanceof Uint8Array
						? value.byteLength
						: 0)
		}
		if (bytes > maxBatchBytes) {
			throw new RangeError('One record exceeds the 8 MiB batch payload limit')
		}
		if (bytes + this.#bytes > maxBatchBytes || this.rows.length >= 4096) {
			return false
		}
		let id = (row.items[this.#schema.idPosition] as Primitive).value
		if (this.#ids.has(id)) {
			throw new TypeError('Duplicate id in upsert batch')
		}
		this.#ids.add(id)
		this.#bytes += bytes
		this.rows.push(row)
		return true
	}
	value() {
		return new List(this.rows, new ListType(this.#schema.row))
	}
}

export function batch(schema: Schema, records: readonly unknown[]) {
	let result = new Batch(schema)
	for (let record of records) {
		if (!result.append(encodeRow(schema, record))) {
			throw new RangeError('Batch too large. Use import() to commit multiple batches.')
		}
	}
	return result.value()
}

export function decode(schema: Schema, names: readonly string[], row: unknown[], offset: number) {
	let fields: Record<string, unknown> = Object.create(null)
	for (let i = 0; i < names.length; i++) {
		let name = names[i]!
		let value = row[i + offset]
		let field = schema.vectors.get(name)
		if (field) {
			let packed = field.vector.fromBytes(value as Uint8Array)
			if (packed.dimension !== field.dimensions) {
				throw new Error(`Invalid vector dimension for "${name}"`)
			}
			value = packed.toTypedArray()
		}
		fields[name] = value
	}
	return fields
}
