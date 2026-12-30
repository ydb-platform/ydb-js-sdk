/// <reference lib="esnext.temporal" preserve="true" />

import {
	Bool,
	Double,
	Int32,
	Int64,
	type Primitive,
	Text,
	Timestamp,
	Uint32,
	Uint64,
} from '@ydbjs/value/primitive'
import {
	Column,
	type ColumnBaseConfig,
	type ColumnBuilderBaseConfig,
	type ColumnBuilderRuntimeConfig,
	type ColumnType,
	type GetColumnData,
	type InferModelFromColumns,
	type MakeColumnConfig,
	type Simplify,
	Table,
	type TableConfig,
	entityKind,
	getTableColumns,
	getTableName,
} from 'drizzle-orm'

export class YdbColumn<
	T extends ColumnBaseConfig<ColumnType> = ColumnBaseConfig<ColumnType>,
> extends Column<T> {
	static override readonly [entityKind] = 'YdbColumn'

	override getSQLType(): string {
		return this.columnType
	}
}

type BuilderConfig = ColumnBuilderBaseConfig<ColumnType>

class YdbColumnBuilder<T extends BuilderConfig> {
	declare readonly _: T
	#config: ColumnBuilderRuntimeConfig<T['data']>
	#encode: (value: T['data']) => T['driverParam']

	constructor(
		config: ColumnBuilderRuntimeConfig<T['data']>,
		encode: (value: T['data']) => T['driverParam']
	) {
		this.#config = config
		this.#encode = encode
	}

	notNull() {
		return new YdbColumnBuilder<T & { notNull: true }>(
			{ ...this.#config, notNull: true },
			this.#encode
		)
	}

	primaryKey() {
		return new YdbColumnBuilder<T & { notNull: true; isPrimaryKey: true }>(
			{ ...this.#config, notNull: true, primaryKey: true },
			this.#encode
		)
	}

	build(table: YdbTable, key: string) {
		let field = new YdbColumn(table, {
			...this.#config,
			name: this.#config.name || key,
		})
		field.mapToDriverValue = this.#encode
		return field
	}
}

export type { YdbColumnBuilder }

function column<Type extends ColumnType, Data, Param extends Primitive>(
	dataType: Type,
	columnType: string,
	encode: (value: Data) => Param
) {
	return (name?: string) =>
		new YdbColumnBuilder<{ dataType: Type; data: Data; driverParam: Param }>(
			{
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
			},
			encode
		)
}

export let uint64 = column('bigint uint64', 'Uint64', (value: bigint) => new Uint64(value))
export let uint32 = column('number uint32', 'Uint32', (value: number) => new Uint32(value))
export let int32 = column('number int32', 'Int32', (value: number) => new Int32(value))
export let int64 = column('bigint int64', 'Int64', (value: bigint) => new Int64(value))
export let text = column('string', 'Utf8', (value: string) => new Text(value))
export let boolean = column('boolean', 'Bool', (value: boolean) => new Bool(value))
export let double = column('number double', 'Double', (value: number) => new Double(value))
export let timestamp = column(
	'object',
	'Timestamp',
	(value: Temporal.Instant) => new Timestamp(value)
)

type YdbTableConfig = TableConfig<Record<string, YdbColumn>> & { dialect: 'ydb' }

// A nullable YDB key accepts an explicit NULL, but every key component must be supplied.
type InsertModel<Columns extends Record<string, YdbColumn>> = Simplify<
	InferModelFromColumns<Columns, 'insert'> & {
		[
			K in keyof Columns as Columns[K]['_']['isPrimaryKey'] extends true ? K : never
		]: GetColumnData<Columns[K]>
	}
>

export class YdbTable<T extends YdbTableConfig = YdbTableConfig> extends Table<T> {
	static override readonly [entityKind] = 'YdbTable'
	static readonly PrimaryKey = Symbol.for('ydbjs:drizzle:PrimaryKey')
	declare readonly [YdbTable.PrimaryKey]?: YdbPrimaryKey
	declare readonly $inferSelect: InferModelFromColumns<T['columns']>
	declare readonly $inferInsert: InsertModel<T['columns']>
}

export type YdbTableWithColumns<T extends YdbTableConfig> = YdbTable<T> & T['columns']

class YdbPrimaryKey<C extends YdbColumn = YdbColumn> {
	declare readonly _: { brand: 'YdbPrimaryKey' }
	readonly columns: readonly C[]
	readonly name?: string

	constructor(columns: readonly C[], name?: string) {
		if (!Array.isArray(columns) || !columns.length) {
			throw new TypeError('Expected at least one primary key column')
		}
		this.columns = Object.freeze([...columns])
		if (name !== undefined) this.name = name
		Object.freeze(this)
	}
}

export type { YdbPrimaryKey }

/** Columns define the key order. Declare nullability separately with notNull(). */
export function primaryKey<Columns extends readonly [YdbColumn, ...YdbColumn[]]>(config: {
	columns: Columns
	name?: string
}): YdbPrimaryKey<Columns[number]> {
	return new YdbPrimaryKey(config.columns, config.name)
}

export function getTableConfig(table: YdbTable) {
	let key = table[YdbTable.PrimaryKey]
	return {
		name: getTableName(table),
		columns: Object.values(getTableColumns(table)),
		primaryKeys: key ? [key] : [],
	}
}

// Drizzle's public getTableColumns() and defineRelations() read this symbol, omitted from its declarations.
let tableColumns = (Table as typeof Table & { Symbol: { Columns: symbol } }).Symbol.Columns

interface Builder {
	readonly _: BuilderConfig
	build(table: YdbTable, key: string): YdbColumn
}

// Only the callback needs to distinguish columns with otherwise identical Drizzle types.
type KeyColumn<Key extends PropertyKey> = YdbColumn & { readonly _: { fieldKey: Key } }
type KeyFields<Fields> = { readonly [K in keyof Fields]: KeyColumn<K> }

type YdbColumns<
	Name extends string,
	Fields extends Record<string, Builder>,
	Keys extends PropertyKey,
> = {
	[K in keyof Fields]: YdbColumn<
		MakeColumnConfig<Fields[K]['_'] & (K extends Keys ? { isPrimaryKey: true } : {}), Name>
	>
}

export function ydbTable<
	Name extends string,
	Fields extends Record<string, Builder>,
	Keys extends keyof Fields = never,
>(
	name: Name,
	fields: Fields,
	extra?: (columns: KeyFields<Fields>) => readonly [YdbPrimaryKey<KeyColumn<Keys>>]
) {
	type Config = {
		name: Name
		schema: undefined
		columns: YdbColumns<Name, Fields, Keys>
		dialect: 'ydb'
		isAlias: false
	}
	let table = new YdbTable<Config>(name, undefined, name)
	let columns: Record<string, YdbColumn> = Object.create(null)
	let names = new Set<string>()
	let inline: YdbColumn[] = []
	for (let [key, builder] of Object.entries(fields)) {
		let field = builder.build(table, key)
		if (names.has(field.name))
			throw new Error(`Duplicate column "${field.name}" in table "${name}"`)
		names.add(field.name)
		if (field.primary) inline.push(field)
		columns[key] = field
		Object.defineProperty(table, key, { value: field, enumerable: true, configurable: true })
	}
	Object.defineProperty(table, tableColumns, { value: columns })
	let key: YdbPrimaryKey | undefined
	if (extra) {
		if (inline.length) throw new Error('Cannot combine inline and table primary keys')
		let own = new Set(Object.values(columns))
		let configs = extra(columns as KeyFields<Fields>)
		if (
			!Array.isArray(configs) ||
			configs.length !== 1 ||
			!(configs[0] instanceof YdbPrimaryKey)
		) {
			throw new Error('Declare exactly one primary key in the table callback')
		}
		key = configs[0]
		for (let part of key.columns) {
			if (!own.has(part)) throw new Error(`Primary key column must belong to table "${name}"`)
			if (part.primary) throw new Error(`Duplicate primary key column "${part.name}"`)
			Object.defineProperty(part, 'primary', { value: true })
		}
	} else if (inline.length) {
		key = new YdbPrimaryKey(inline)
	}
	if (key) Object.defineProperty(table, YdbTable.PrimaryKey, { value: key })
	return table as YdbTableWithColumns<Config>
}
