import type { Definition, Index, VectorField } from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import {
	BoolType,
	DoubleType,
	Int32Type,
	Int64Type,
	Uint32Type,
	Uint64Type,
	Utf8Type,
} from '@ydbjs/value/primitive'
import { BitVector, Float32Vector, Int8Vector, Uint8Vector } from '@ydbjs/value/vector'
import { getTableColumns } from 'drizzle-orm'
import type { YdbColumn } from './columns.js'
import type { YdbIndex, YdbVectorIndexOptions } from './indexes.js'
import { type YdbTable, checkTable, getTableConfig } from './table.js'

let scalars = {
	string: Utf8Type,
	boolean: BoolType,
	'number int32': Int32Type,
	'number uint32': Uint32Type,
	'bigint int64': Int64Type,
	'bigint uint64': Uint64Type,
	'number double': DoubleType,
}
let vectors = { bit: BitVector, float: Float32Vector, int8: Int8Vector, uint8: Uint8Vector }

type Columns<T extends YdbTable> = T['_']['columns']
type KeyNames<T extends YdbTable> = {
	[K in keyof Columns<T>]: Columns<T>[K]['_']['isPrimaryKey'] extends true ? K : never
}[keyof Columns<T>] &
	string

type InlineKey<T extends YdbTable, K extends string = KeyNames<T>> =
	K extends KeyNames<T> ? (Exclude<KeyNames<T>, K> extends never ? [K] : KeyNames<T>[]) : never

type KeyOrder<T extends YdbTable> = NonNullable<T[typeof YdbTable.PrimaryKey]>['_']['order']

// Only the leading key is excluded from hybrid IN predicates.
export type SearchKey<T extends YdbTable> =
	KeyOrder<T> extends readonly [string, ...string[]] ? KeyOrder<T> : InlineKey<T>

type Scalar<C extends YdbColumn = YdbColumn> = InstanceType<
	(typeof scalars)[C['dataType'] & keyof typeof scalars]
>
type Field<C extends YdbColumn> = C['dataType'] extends 'array vector'
	? {
			dimensions: number
			vector: Extract<
				VectorField['vector'],
				{ prototype: { toTypedArray(): C['_']['data'] } }
			>
		}
	: C['_']['notNull'] extends true
		? Scalar<C>
		: OptionalType<Scalar<C>>

export type SearchFields<T extends YdbTable> = {
	[
		K in keyof Columns<T> as Columns<T>[K]['dataType'] extends
			| keyof typeof scalars
			| 'array vector'
			? K
			: never
	]: Field<Columns<T>[K]>
}

type FieldName<C> = C extends { _: { fieldKey: infer K extends string } } ? K : never
type IndexColumns<I extends YdbIndex> = I['columns'] extends readonly [...infer Prefix, infer Last]
	? { field: FieldName<Last> } & (Prefix extends []
			? {}
			: { prefix: FieldName<Prefix[number]>[] })
	: never

type SearchIndex<I extends YdbIndex> = I['kind'] extends YdbVectorIndexOptions
	? { kind: 'vector' } & YdbVectorIndexOptions & IndexColumns<I>
	: I['kind'] extends { mode: 'relevance'; ngram: undefined }
		? { kind: 'fulltext' } & IndexColumns<I>
		: never

export type SearchIndexes<T extends YdbTable> = {
	[
		I in NonNullable<T[typeof YdbTable.Indexes]>[number] as SearchIndex<I> extends never
			? never
			: I['name']
	]: SearchIndex<I>
}

export function searchDefinition<T extends YdbTable>(table: T) {
	checkTable(table)
	let { name, primaryKeys, indexes } = getTableConfig(table)
	let key = primaryKeys[0]
	if (!key) throw new TypeError('Search requires a declared primary key')
	let names = new Map<YdbColumn, string>()
	let columns: Record<string, string> = Object.create(null)
	let fields: Record<string, Scalar | OptionalType<Scalar> | VectorField> = Object.create(null)
	for (let [prop, column] of Object.entries(getTableColumns(table))) {
		let type = column.dataType
		if (column.vector) {
			fields[prop] = {
				vector: vectors[column.vector.type],
				dimensions: column.vector.dimensions,
			}
		} else if (Object.hasOwn(scalars, type)) {
			let Scalar = scalars[type as keyof typeof scalars]
			let value = new Scalar()
			fields[prop] = column.notNull ? value : new OptionalType(value)
		} else continue
		columns[prop] = column.name
		names.set(column, prop)
	}
	let primaryKey = key.columns.map((column) => {
		if (
			!column.notNull ||
			!names.has(column) ||
			!['Utf8', 'Int32', 'Uint32', 'Int64', 'Uint64', 'Serial', 'BigSerial'].includes(
				column.columnType
			)
		)
			throw new TypeError(
				'Search requires non-null Utf8, Int32, Uint32, Int64 or Uint64 keys in their native modes'
			)
		return names.get(column)!
	})
	let declared: Record<string, Index> = Object.create(null)
	for (let index of indexes) {
		let { kind } = index
		if (typeof kind !== 'object') continue
		if ('mode' in kind && (kind.mode !== 'relevance' || kind.ngram)) continue
		let prefix = index.columns.map((column) => {
			if (!names.has(column))
				throw new TypeError(`Unsupported search index column "${column.name}"`)
			return names.get(column)!
		})
		let field = prefix.pop()!
		let settings =
			'mode' in kind
				? {
						kind: 'fulltext' as const,
						tokenizer: kind.tokenizer,
						lowercase: kind.lowercase,
						...(kind.stemming && { stemming: kind.stemming }),
					}
				: { kind: 'vector' as const, ...kind }
		declared[index.name] = { ...settings, field, ...(prefix.length ? { prefix } : {}) }
	}
	if (!Object.keys(declared).length)
		throw new Error('Declare a BM25 or vector index before opening a search collection')
	return { table: name, fields, columns, primaryKey, indexes: declared } as Definition<
		SearchKey<T>,
		SearchFields<T>,
		SearchIndexes<T>
	>
}
