/// <reference lib="esnext.temporal" preserve="true" />

import { isUint8Array } from 'node:util/types'
import type { Decimal } from '@ydbjs/value/decimal'
import * as value from '@ydbjs/value/primitive'
import {
	Column,
	type ColumnBaseConfig,
	type ColumnBuilderBaseConfig,
	type ColumnBuilderRuntimeConfig,
	type ColumnType,
	type SQL,
	entityKind,
	isSQLWrapper,
	sql,
} from 'drizzle-orm'
import { withMode } from './column-mode.js'
import type { YdbVectorConfig } from './vector.js'
import type { YdbTable } from './core.js'

export class YdbColumn<
	T extends ColumnBaseConfig<ColumnType> = ColumnBaseConfig<ColumnType>,
> extends Column<T> {
	static override readonly [entityKind] = 'YdbColumn'

	declare readonly vector?: YdbVectorConfig
	declare readonly customCodec?: object

	override getSQLType(): string {
		return this.columnType
	}
}

export type BuilderConfig = ColumnBuilderBaseConfig<ColumnType>

type ColumnConfig<Data> = ColumnBuilderRuntimeConfig<Data> & {
	vector?: YdbVectorConfig | undefined
	customCodec?: object
}

type UtcColumn =
	| value.Date
	| value.Date32
	| value.Datetime
	| value.Datetime64
	| value.Timestamp
	| value.Timestamp64

class YdbColumnBuilder<T extends BuilderConfig> {
	declare readonly _: T
	#config: ColumnConfig<T['data']>
	#encode: (value: T['data']) => T['driverParam']
	#decode: ((value: unknown) => T['data']) | undefined

	constructor(
		config: ColumnConfig<T['data']>,
		encode: (value: T['data']) => T['driverParam'],
		decode?: (value: unknown) => T['data']
	) {
		this.#config = config
		this.#encode = encode
		this.#decode = decode
	}

	static mapped<Data>(
		base: unknown,
		codec: {
			encode: ((input: Data) => unknown) | undefined
			decode: ((input: unknown) => Data) | undefined
		}
	) {
		if (!(base instanceof YdbColumnBuilder))
			throw new TypeError('Expected a YDB column builder')
		let { encode: toDriver, decode: fromDriver } = codec
		let encode = base.#encode
		let decode = base.#decode
		let { columnType, name } = base.#config
		return new YdbColumnBuilder<{
			dataType: 'custom'
			data: Data
			driverParam: value.Primitive | Decimal
		}>(
			{ ...columnConfig('custom', columnType, name), customCodec: codec },
			toDriver ? (input) => encode(toDriver(input)) : encode,
			fromDriver ? (input) => fromDriver(decode ? decode(input) : input) : decode
		)
	}

	#options(patch: Partial<ColumnConfig<T['data']>>) {
		return [{ ...this.#config, ...patch }, this.#encode, this.#decode] as const
	}

	/** Override the application type only. The column keeps its original codec and runtime checks. */
	$type<Data>() {
		return this as unknown as YdbColumnBuilder<
			ColumnBuilderBaseConfig<ColumnType> & Omit<T, 'data'> & { data: Data }
		>
	}

	notNull() {
		return new YdbColumnBuilder<T & { notNull: true }>(...this.#options({ notNull: true }))
	}

	primaryKey() {
		return new YdbColumnBuilder<T & { notNull: true; isPrimaryKey: true }>(
			...this.#options({ notNull: true, primaryKey: true })
		)
	}

	/** A literal DEFAULT in the table definition. Omitted values are filled by YDB. */
	default(input: T extends { isAutoincrement: true } ? never : T['data']) {
		if (input == null || typeof input === 'function' || isSQLWrapper(input)) {
			throw new TypeError('Expected a non-null literal DEFAULT')
		}
		if (this.#config.hasDefault) throw new Error('Column already has a default')
		return new YdbColumnBuilder<T & { hasDefault: true; hasLiteralDefault: true }>(
			...this.#options({ default: input, hasDefault: true })
		)
	}

	/** Called synchronously once per omitted INSERT value when values() builds a statement. */
	$defaultFn(fn: T extends { isAutoincrement: true } ? never : () => T['data'] | SQL) {
		if (typeof fn !== 'function') throw new TypeError('Expected a synchronous default function')
		return this.#runtimeDefault(fn)
	}

	/** Generate one client-side UUIDv4 per omitted INSERT value. */
	defaultRandom(this: T['driverParam'] extends value.Uuid ? YdbColumnBuilder<T> : never) {
		if (this.#config.customCodec || this.#config.columnType !== 'Uuid')
			throw new TypeError('defaultRandom() requires a UUID column')
		return this.#runtimeDefault(() => crypto.randomUUID())
	}

	/** YDB evaluates UTC time in the INSERT statement. This does not add a schema DEFAULT. */
	defaultNow(this: T['driverParam'] extends UtcColumn ? YdbColumnBuilder<T> : never) {
		if (this.#config.customCodec) throw new TypeError('Use $defaultFn() for custom columns')
		let now: SQL
		switch (this.#config.columnType) {
			case 'Date':
			case 'Date32':
				now = sql`CurrentUtcDate()`
				break
			case 'Datetime':
			case 'Datetime64':
				now = sql`CurrentUtcDatetime()`
				break
			case 'Timestamp':
			case 'Timestamp64':
				// A Date returned by INSERT must still match the stored timestamp in an equality filter.
				now =
					this.#config.dataType === 'object date'
						? sql`Unwrap(DateTime::FromMilliseconds(DateTime::ToMilliseconds(CurrentUtcTimestamp())))`
						: sql`CurrentUtcTimestamp()`
				break
			default:
				throw new TypeError(
					'defaultNow() requires a UTC date, datetime or timestamp column'
				)
		}
		return this.#runtimeDefault(() => now)
	}

	#runtimeDefault(fn: () => T['data'] | SQL) {
		if (this.#config.hasDefault) throw new Error('Column already has a default')
		return new YdbColumnBuilder<T & { hasDefault: true; hasRuntimeDefault: true }>(
			...this.#options({ defaultFn: fn, hasDefault: true })
		)
	}

	/** Fills an omitted SET value once per UPDATE and supplies INSERT values without another default. */
	$onUpdateFn(
		fn: T extends { isPrimaryKey: true } | { isAutoincrement: true }
			? never
			: () => T['data'] | SQL
	) {
		if (typeof fn !== 'function') throw new TypeError('Expected a synchronous update function')
		if (this.#config.onUpdateFn) throw new Error('Column already has an update function')
		if (
			this.#config.hasDefault &&
			this.#config.default === undefined &&
			!this.#config.defaultFn
		)
			throw new Error('Serial columns cannot have update functions')
		return new YdbColumnBuilder<T & { hasDefault: true; hasRuntimeDefault: true }>(
			...this.#options({ onUpdateFn: fn })
		)
	}

	$onUpdate(fn: Parameters<this['$onUpdateFn']>[0]) {
		return this.$onUpdateFn(fn)
	}

	build(table: YdbTable, key: string) {
		let field = new YdbColumn(table, {
			...this.#config,
			hasDefault: this.#config.hasDefault || this.#config.onUpdateFn !== undefined,
			name: this.#config.name || key,
		})
		if (this.#config.vector)
			Object.defineProperty(field, 'vector', { value: this.#config.vector })
		if (this.#config.customCodec)
			Object.defineProperty(field, 'customCodec', { value: this.#config.customCodec })
		field.mapToDriverValue = this.#encode
		if (this.#decode) field.mapFromDriverValue = this.#decode
		return field
	}
}

export type { YdbColumnBuilder }
export let mappedColumn = YdbColumnBuilder.mapped

export function columnConfig(dataType: ColumnType, columnType: string, name?: string) {
	return {
		name: name ?? '',
		keyAsName: !name,
		dataType,
		columnType,
		notNull: false,
		primaryKey: false,
		hasDefault: false,
		isUnique: false,
		uniqueName: undefined,
		uniqueType: undefined,
		default: undefined,
		defaultFn: undefined,
		onUpdateFn: undefined,
		generated: undefined,
		generatedIdentity: undefined,
	}
}

export function column<Type extends ColumnType, Data, Param extends value.Primitive | Decimal>(
	dataType: Type,
	columnType: string,
	encode: (value: Data) => Param,
	decode?: (value: unknown) => Data,
	vector?: YdbVectorConfig
) {
	return (name?: string) =>
		new YdbColumnBuilder<{ dataType: Type; data: Data; driverParam: Param }>(
			{ ...columnConfig(dataType, columnType, name), vector },
			encode,
			decode
		)
}

function sequence<Type extends ColumnType, Data, Param extends value.Primitive>(
	dataType: Type,
	columnType: string,
	encode: (v: Data) => Param,
	decode?: (value: unknown) => Data
) {
	return (name?: string) => {
		if (name !== undefined && typeof name !== 'string')
			throw new TypeError('Expected a serial column name')
		return new YdbColumnBuilder<{
			dataType: Type
			data: Data
			driverParam: Param
			notNull: true
			hasDefault: true
			isAutoincrement: true
		}>(
			{ ...columnConfig(dataType, columnType, name), notNull: true, hasDefault: true },
			encode,
			decode
		)
	}
}

function safeInteger(input: number) {
	if (!Number.isSafeInteger(input))
		throw new RangeError(
			'Expected a safe integer. Use bigint or string mode for larger values.'
		)
	return input
}

function readNumber(input: unknown) {
	return safeInteger(Number(input))
}

function integerText(input: string) {
	if (typeof input !== 'string' || !/^(?:0|-?[1-9]\d{0,19})$/u.test(input))
		throw new TypeError('Expected a canonical decimal integer string')
	return BigInt(input)
}

// Explicit IDs do not advance a YDB sequence. Synchronize it after importing existing rows.
export let smallserial = sequence('number int16', 'SmallSerial', (v: number) => new value.Int16(v))
export let serial = sequence('number int32', 'Serial', (v: number) => new value.Int32(v))
export let bigserial = withMode('bigint', {
	bigint: sequence('bigint int64', 'BigSerial', (v: bigint) => new value.Int64(v)),
	number: sequence(
		'number int53',
		'BigSerial',
		(v: number) => new value.Int64(BigInt(safeInteger(v))),
		readNumber
	),
	string: sequence(
		'string int64',
		'BigSerial',
		(v: string) => new value.Int64(integerText(v)),
		String
	),
})

export let uint8 = column('number uint8', 'Uint8', (v: number) => new value.Uint8(v))
export let uint16 = column('number uint16', 'Uint16', (v: number) => new value.Uint16(v))
export let uint32 = column('number uint32', 'Uint32', (v: number) => new value.Uint32(v))
export let uint64 = withMode('bigint', {
	bigint: column('bigint uint64', 'Uint64', (v: bigint) => new value.Uint64(v)),
	number: column(
		'number uint53',
		'Uint64',
		(v: number) => new value.Uint64(BigInt(safeInteger(v))),
		readNumber
	),
	string: column(
		'string uint64',
		'Uint64',
		(v: string) => new value.Uint64(integerText(v)),
		String
	),
})
export let int8 = column('number int8', 'Int8', (v: number) => new value.Int8(v))
export let int16 = column('number int16', 'Int16', (v: number) => new value.Int16(v))
export let int32 = column('number int32', 'Int32', (v: number) => new value.Int32(v))
export let int64 = withMode('bigint', {
	bigint: column('bigint int64', 'Int64', (v: bigint) => new value.Int64(v)),
	number: column(
		'number int53',
		'Int64',
		(v: number) => new value.Int64(BigInt(safeInteger(v))),
		readNumber
	),
	string: column('string int64', 'Int64', (v: string) => new value.Int64(integerText(v)), String),
})
export let float = column('number float', 'Float', (v: number) => new value.Float(v))
export let double = column('number double', 'Double', (v: number) => new value.Double(v))
export let boolean = column('boolean', 'Bool', (v: boolean) => new value.Bool(v))
export let text = column('string', 'Utf8', (v: string) => new value.Text(v))
export let bytes = withMode('uint8array', {
	uint8array: column('object buffer', 'String', (v: Uint8Array) => new value.Bytes(v)),
	buffer: column(
		'object buffer',
		'String',
		(input: Buffer) => {
			if (!Buffer.isBuffer(input))
				throw new TypeError('Expected a Buffer for bytes in buffer mode')
			return new value.Bytes(input)
		},
		(input): Buffer => {
			if (Buffer.isBuffer(input)) return input
			if (!isUint8Array(input)) throw new TypeError('Expected binary data from YDB')
			return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
		}
	),
})
export let yson = column('object buffer', 'Yson', (v: Uint8Array) => new value.Yson(v))
export let uuid = column('string uuid', 'Uuid', (v: string) => new value.Uuid(v))
export let dyNumber = column('string numeric', 'DyNumber', (v: string) => new value.DyNumber(v))
export let interval = column(
	'object duration',
	'Interval',
	(v: Temporal.Duration) => new value.Interval(v)
)
export let interval64 = column(
	'object duration',
	'Interval64',
	(v: Temporal.Duration) => new value.Interval64(v)
)
export let tzDatetime = column(
	'object',
	'TzDatetime',
	(v: Temporal.ZonedDateTime) => new value.TzDatetime(v)
)
export let tzDatetime64 = column(
	'object',
	'TzDatetime64',
	(v: Temporal.ZonedDateTime) => new value.TzDatetime64(v)
)
export let tzTimestamp = column(
	'object',
	'TzTimestamp',
	(v: Temporal.ZonedDateTime) => new value.TzTimestamp(v)
)
export let tzTimestamp64 = column(
	'object',
	'TzTimestamp64',
	(v: Temporal.ZonedDateTime) => new value.TzTimestamp64(v)
)

// A zoned calendar date has no time of day. Preserve the SDK's YQL text without inventing one.
function zonedDateText(input: unknown) {
	return (input as value.Primitive).value as string
}

export let tzDate = column(
	'string date',
	'TzDate',
	(v: string) => new value.TzDate(v),
	zonedDateText
)
export let tzDate32 = column(
	'string date',
	'TzDate32',
	(v: string) => new value.TzDate32(v),
	zonedDateText
)

export type JsonValue =
	| string
	| boolean
	| number
	| readonly (JsonValue | null)[]
	| { readonly [key: string]: JsonValue | null }

function jsonText(input: unknown) {
	// JSON.stringify silently turns non-finite numbers into null, even for NOT NULL columns.
	if (typeof input === 'number' && !Number.isFinite(input))
		throw new RangeError('Expected a finite JSON number')
	return JSON.stringify(input)
}

export function json<T = JsonValue>(name?: string) {
	return column('object json', 'Json', (v: T) => new value.Json(jsonText(v)))(name)
}

export function jsonDocument<T = JsonValue>(name?: string) {
	return column(
		'object json',
		'JsonDocument',
		(v: T) => new value.JsonDocument(jsonText(v))
	)(name)
}
