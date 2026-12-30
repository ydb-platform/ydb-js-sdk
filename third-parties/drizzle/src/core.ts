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
	type InferTableColumnsModels,
	type MakeColumnConfig,
	Table,
	type TableConfig,
	entityKind,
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

export class YdbTable<T extends YdbTableConfig = YdbTableConfig> extends Table<T> {
	static override readonly [entityKind] = 'YdbTable'
}

export type YdbTableWithColumns<T extends YdbTableConfig> = YdbTable<T> &
	T['columns'] &
	InferTableColumnsModels<T['columns']>

// Drizzle's public getTableColumns() and defineRelations() read this symbol, omitted from its declarations.
let tableColumns = (Table as typeof Table & { Symbol: { Columns: symbol } }).Symbol.Columns

interface Builder {
	readonly _: BuilderConfig
	build(table: YdbTable, key: string): YdbColumn
}

type YdbColumns<Name extends string, Fields extends Record<string, Builder>> = {
	[Key in keyof Fields]: YdbColumn<MakeColumnConfig<Fields[Key]['_'], Name>>
}

export function ydbTable<Name extends string, Fields extends Record<string, Builder>>(
	name: Name,
	fields: Fields
) {
	type Config = {
		name: Name
		schema: undefined
		columns: YdbColumns<Name, Fields>
		dialect: 'ydb'
		isAlias: false
	}
	let table = new YdbTable<Config>(name, undefined, name)
	let columns: Record<string, YdbColumn> = Object.create(null)
	let names = new Set<string>()
	for (let [key, builder] of Object.entries(fields)) {
		let field = builder.build(table, key)
		if (names.has(field.name))
			throw new Error(`Duplicate column "${field.name}" in table "${name}"`)
		names.add(field.name)
		columns[key] = field
		Object.defineProperty(table, key, { value: field, enumerable: true, configurable: true })
	}
	Object.defineProperty(table, tableColumns, { value: columns })
	return table as YdbTableWithColumns<Config>
}
