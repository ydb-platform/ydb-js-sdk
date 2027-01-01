import {
	type GetColumnData,
	type InferModelFromColumns,
	type MakeColumnConfig,
	type Simplify,
	Table,
	type TableConfig,
	entityKind,
	getTableColumns,
	getTableName,
	isTableAlias,
	sql,
} from 'drizzle-orm'
import type { BuilderConfig, YdbColumn } from './columns.js'
import { YdbIndex, checkIndexName } from './indexes.js'

type YdbTableConfig = TableConfig<Record<string, YdbColumn>> & { dialect: 'ydb' }

// Even a nullable key component must be supplied unless YDB can generate it.
type InsertModel<Columns extends Record<string, YdbColumn>> = Simplify<
	InferModelFromColumns<Columns, 'insert'> & {
		[
			K in keyof Columns as Columns[K]['_'] extends { isPrimaryKey: true; hasDefault: false }
				? K
				: never
		]: GetColumnData<Columns[K]>
	}
>

export class YdbTable<
	T extends YdbTableConfig = YdbTableConfig,
	I extends YdbIndex = YdbIndex,
> extends Table<T> {
	static override readonly [entityKind] = 'YdbTable'
	static readonly PrimaryKey = Symbol.for('ydbjs:drizzle:PrimaryKey')
	declare readonly [YdbTable.PrimaryKey]?: YdbPrimaryKey
	static readonly Indexes = Symbol.for('ydbjs:drizzle:Indexes')
	declare readonly [YdbTable.Indexes]?: readonly I[]
	declare readonly $inferSelect: InferModelFromColumns<T['columns']>
	declare readonly $inferInsert: InsertModel<T['columns']>
}

export type YdbTableWithColumns<T extends YdbTableConfig, I extends YdbIndex = YdbIndex> = YdbTable<
	T,
	I
> &
	T['columns']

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
		indexes: table[YdbTable.Indexes] ?? [],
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
type KeyFields<Fields extends Record<string, Builder>> = {
	readonly [K in keyof Fields]: KeyColumn<K> & {
		readonly _: { dataType: Fields[K]['_']['dataType'] }
	}
}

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
	I extends YdbIndex = YdbIndex,
>(
	name: Name,
	fields: Fields,
	extra?: (columns: KeyFields<Fields>) => readonly (YdbPrimaryKey<KeyColumn<Keys>> | I)[]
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
	let key = inline.length ? new YdbPrimaryKey(inline) : undefined
	if (extra) {
		let configs = extra(columns as KeyFields<Fields>)
		if (!Array.isArray(configs)) throw new TypeError('Expected an array of table constraints')
		let indexes: YdbIndex[] = []
		let own = new Set(Object.values(columns))
		for (let config of configs) {
			if (config instanceof YdbIndex) {
				if (indexes.some((idx) => idx.name === config.name))
					throw new Error(`Duplicate index "${config.name}"`)
				for (let part of [...config.columns, ...config.covering]) {
					if (!own.has(part))
						throw new Error(
							`Index "${config.name}" must reference columns from "${name}"`
						)
				}
				indexes.push(config)
				continue
			}
			if (!(config instanceof YdbPrimaryKey))
				throw new TypeError('Expected a YDB primary key or index')
			if (inline.length) throw new Error('Cannot combine inline and table primary keys')
			if (key) throw new Error('Declare only one primary key per table')
			key = config
			for (let part of config.columns) {
				if (!own.has(part))
					throw new Error(`Primary key column must belong to table "${name}"`)
				if (part.primary) throw new Error(`Duplicate primary key column "${part.name}"`)
				Object.defineProperty(part, 'primary', { value: true })
			}
		}
		if (indexes.length)
			Object.defineProperty(table, YdbTable.Indexes, { value: Object.freeze(indexes) })
	}
	if (key) {
		for (let index of table[YdbTable.Indexes] ?? []) {
			if (typeof index.kind !== 'object' || !('mode' in index.kind)) continue
			let prefix = index.columns.slice(0, -1)
			if (key.columns.every((part) => prefix.includes(part)))
				throw new Error('A full-text index prefix cannot contain the entire primary key')
		}
		if (key.columns.some((field) => field.onUpdateFn))
			throw new Error('Primary key columns cannot have update functions')
		Object.defineProperty(table, YdbTable.PrimaryKey, { value: key })
	}
	return table as YdbTableWithColumns<Config, I>
}

export function checkTable(table: unknown): asserts table is YdbTable {
	if (!(table instanceof YdbTable) || isTableAlias(table)) {
		throw new TypeError('Expected a YDB table without an alias')
	}
}

export class YdbIndexView<T extends YdbTable = YdbTable> {
	readonly table: T
	readonly name: string

	constructor(table: T, name: string) {
		checkTable(table)
		checkIndexName(name)
		this.table = table
		this.name = name
	}

	getSQL() {
		return sql`${this.table} VIEW ${sql.identifier(this.name)}`
	}

	shouldOmitSQLParens() {
		return true
	}
}

export function indexView<T extends YdbTable>(table: T, name: string) {
	return new YdbIndexView(table, name)
}
