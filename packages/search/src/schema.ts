import { type Fragment, type UnsafeString, fragment, identifier, join, unsafe } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import type { Type } from '@ydbjs/value'
import type { List } from '@ydbjs/value/list'
import { OptionalType } from '@ydbjs/value/optional'
import {
	BoolType,
	BytesType,
	DoubleType,
	Int32Type,
	Int64Type,
	JsonType,
	TextType,
	Uint32Type,
	Uint64Type,
	Utf8Type,
} from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'
import { StructType } from '@ydbjs/value/struct'
import { BitVector, Float32Vector, Int8Vector, Uint8Vector } from '@ydbjs/value/vector'

import type { Fields, Index, Indexes, Key, Metric, Scalar, VectorField } from './types.js'

export function object(value: unknown, where: string): asserts value is Record<string, unknown> {
	if (
		!value ||
		typeof value !== 'object' ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
	) {
		throw new TypeError(`${where} must be a plain object`)
	}
}

// Dropping a hidden or unsupported term could widen a deleteWhere operation.
export function entries(input: unknown, where: string): [string, unknown][] {
	object(input, where)

	return Reflect.ownKeys(input).map((key) => {
		let property = Object.getOwnPropertyDescriptor(input, key)
		if (typeof key !== 'string' || !property?.enumerable || !('value' in property)) {
			throw new TypeError(`Expected enumerable string keys and data properties in ${where}`)
		}

		return [key, property.value]
	})
}

export function options(value: unknown, names: readonly string[], where: string) {
	object(value, where)

	for (let key of Object.keys(value)) {
		if (!names.includes(key)) {
			throw new TypeError(`Unknown ${where} option "${key}"`)
		}
	}
}

export function positive(value: number, name: string, max = Number.MAX_SAFE_INTEGER) {
	if (!Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new RangeError(`${name} must be a positive integer no greater than ${max}`)
	}

	return value
}

export function quote(name: string) {
	if (typeof name !== 'string' || !name.trim() || !name.isWellFormed() || /\p{Cc}/u.test(name)) {
		throw new TypeError('Expected a non-empty table, column or index name')
	}

	return identifier(name)
}

export function vectorType(field: VectorField) {
	switch (field.vector) {
		case Float32Vector:
			return 'float' as const
		case Int8Vector:
			return 'int8' as const
		case Uint8Vector:
			return 'uint8' as const
		case BitVector:
			return 'bit' as const
		default:
			throw new TypeError('Unsupported vector codec')
	}
}

export function metric(index: Metric) {
	if ((index.distance === undefined) === (index.similarity === undefined)) {
		throw new TypeError('Specify exactly one distance or similarity')
	}

	if (index.distance !== undefined) {
		let name = index.distance
		if (!['cosine', 'euclidean', 'manhattan'].includes(name)) {
			throw new TypeError('Unknown distance')
		}

		return {
			parameter: 'distance',
			name,
			fn: name[0]!.toUpperCase() + name.slice(1) + 'Distance',
			order: 'ASC',
		} as const
	}

	let name = index.similarity
	if (name !== 'cosine' && name !== 'inner_product') {
		throw new TypeError('Unknown similarity')
	}

	return {
		parameter: 'similarity',
		name,
		fn: name === 'cosine' ? 'CosineSimilarity' : 'InnerProductSimilarity',
		order: 'DESC',
	} as const
}

export function base(type: Type): Scalar {
	return (type instanceof OptionalType ? type.itemType : type) as Scalar
}

export function keyType(type: unknown): type is Key {
	return (
		type instanceof Uint64Type ||
		type instanceof TextType ||
		type instanceof Utf8Type ||
		type instanceof Uint32Type ||
		type instanceof Int32Type ||
		type instanceof Int64Type
	)
}

function checkedIndex(schema: Schema, name: string, input: Index): Index {
	object(input, name)

	// Validate the snapshot used by HybridRank: index names are embedded as string literals.
	let index = { ...input }
	let { name: physical = name } = index

	if (!name || typeof physical !== 'string' || !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(physical)) {
		throw new TypeError(`Invalid search index name "${physical}"`)
	}

	let common = ['kind', 'field', 'prefix', 'name']
	options(
		index,
		common.concat(
			index.kind === 'vector'
				? ['distance', 'similarity', 'levels', 'clusters']
				: ['ranking', 'tokenizer', 'lowercase', 'stemming']
		),
		name
	)

	if (index.prefix !== undefined) {
		if (!Array.isArray(index.prefix)) {
			throw new TypeError(`Invalid prefix for ${name}`)
		}

		let prefix = Object.freeze([...index.prefix])
		if (!prefix.length || new Set(prefix).size !== prefix.length) {
			throw new TypeError(`Invalid prefix for ${name}`)
		}

		if (index.kind === 'fulltext' && schema.primaryKey.every((part) => prefix.includes(part))) {
			throw new TypeError('A full-text prefix cannot contain the entire primary key')
		}

		index.prefix = prefix

		for (let key of prefix) {
			let type = schema.columns.get(key)

			if (
				(key === 'id' && schema.shorthand) ||
				key === index.field ||
				!(keyType(type) || type instanceof BoolType)
			) {
				throw new TypeError(`Invalid prefix column "${key}" for ${name}`)
			}
		}
	}

	if (index.kind === 'vector') {
		let field = schema.vectors.get(index.field)
		if (!field) {
			throw new TypeError(`Index ${name} requires a vector field`)
		}

		if (metric(index).name === 'cosine') {
			schema.cosine.add(index.field)
		}

		if (index.levels !== undefined) {
			positive(index.levels, 'levels', 16)
		}

		if (index.clusters !== undefined) {
			if (
				positive(index.clusters, 'clusters', 2048) < 2 ||
				index.clusters * field.dimensions > 4194304 ||
				index.clusters ** (index.levels ?? 1) > 1073741824
			) {
				throw new RangeError(`Invalid cluster count for ${name}`)
			}
		}
	} else if (index.kind === 'fulltext') {
		let field = schema.columns.get(index.field)

		if (
			!field ||
			typeToString(base(field)) !== 'Utf8' ||
			(index.ranking !== undefined && index.ranking !== 'bm25')
		) {
			throw new TypeError(`Index ${name} requires a Utf8 field and BM25 ranking`)
		}

		if (
			(index.tokenizer !== undefined && index.tokenizer !== 'standard') ||
			(index.lowercase !== undefined && typeof index.lowercase !== 'boolean') ||
			(index.stemming !== undefined &&
				index.stemming !== 'english' &&
				index.stemming !== 'russian')
		) {
			throw new TypeError(`Invalid text analyzer for ${name}`)
		}
	} else {
		throw new TypeError(`Unknown index kind for ${name}`)
	}

	return Object.freeze(index)
}

type Layout = {
	table: string
	id?: Key
	primaryKey?: readonly string[]
	fields: Fields
	columns?: Readonly<Partial<Record<string, string>>>
	indexes?: Indexes
}

export class Schema {
	readonly definition: Layout & { indexes: Indexes }
	readonly table: string
	readonly tableId: UnsafeString

	readonly columns = new Map<string, Type>()
	readonly vectors = new Map<string, VectorField>()
	readonly indexes = new Map<string, Index>()

	readonly nullableJson = new Set<string>()
	readonly cosine = new Set<string>()

	readonly row: StructType
	readonly primaryKey: readonly string[]
	readonly keyPositions: readonly number[]
	readonly shorthand: boolean
	readonly #upsert: Fragment
	readonly scoreAlias: UnsafeString

	readonly defaults: string[] = []
	readonly lookup: readonly string[]

	constructor(definition: Layout) {
		options(
			definition,
			['id', 'primaryKey', 'table', 'fields', 'indexes', 'columns'],
			'collection'
		)
		this.table = definition.table
		this.tableId = Object.freeze(quote(this.table))

		let { id, primaryKey } = definition
		this.shorthand = Object.hasOwn(definition, 'id')

		if (this.shorthand === Object.hasOwn(definition, 'primaryKey')) {
			throw new TypeError('Specify either id or primaryKey')
		}

		if (this.shorthand) {
			if (!keyType(id)) {
				throw new TypeError('id must be a Utf8 or integer key type from @ydbjs/value')
			}

			this.columns.set('id', id)
			primaryKey = ['id']
		}

		if (!Array.isArray(primaryKey) || primaryKey.length === 0) {
			throw new TypeError('primaryKey must be a non-empty array of field names')
		}

		this.primaryKey = Object.freeze(primaryKey.slice())
		if (new Set(this.primaryKey).size !== this.primaryKey.length) {
			throw new TypeError('primaryKey fields must be unique')
		}

		let fields: Fields = Object.create(null)
		let input = definition.fields
		object(input, 'fields')

		for (let [name, field] of Object.entries(input)) {
			quote(name)
			if (
				(name === 'id' && this.shorthand) ||
				name.startsWith('$') ||
				name.startsWith('__ydb_')
			) {
				throw new TypeError(`Reserved field "${name}"`)
			}

			if (field && typeof field === 'object' && 'vector' in field) {
				options(field, ['vector', 'dimensions', 'model'], name)
				let descriptor = Object.freeze({ ...field })

				if (
					descriptor.model !== undefined &&
					(typeof descriptor.model !== 'string' ||
						!descriptor.model.trim() ||
						!descriptor.model.isWellFormed())
				) {
					throw new TypeError('Expected a non-empty Unicode embedding model identifier')
				}

				vectorType(descriptor)
				positive(descriptor.dimensions, `${name}.dimensions`, 16384)

				this.vectors.set(name, descriptor)
				fields[name] = descriptor
				this.columns.set(name, new BytesType())
			} else {
				let type = base(field)

				if (
					!keyType(type) &&
					!(type instanceof BoolType) &&
					!(type instanceof DoubleType) &&
					!(type instanceof JsonType)
				) {
					throw new TypeError(`Unsupported field type for "${name}"`)
				}

				if (field instanceof OptionalType && type instanceof JsonType) {
					this.nullableJson.add(name)
				}

				let column = field instanceof OptionalType ? new OptionalType(type) : field
				if (column instanceof OptionalType) {
					Object.freeze(column)
				}

				fields[name] = column
				this.columns.set(name, column)

				if (!this.primaryKey.includes(name)) {
					this.defaults.push(name)
				}
			}
		}

		for (let name of this.primaryKey) {
			if (!keyType(this.columns.get(name))) {
				throw new TypeError(
					`Primary key field "${name}" must be a required Utf8 or integer column`
				)
			}
		}

		if (this.shorthand && this.columns.size === 1) {
			throw new TypeError('A collection requires at least one field')
		}

		let indexes = definition.indexes
		if (indexes !== undefined) {
			object(indexes, 'indexes')

			let names = new Set<string>()

			for (let [name, index] of Object.entries(indexes)) {
				let checked = checkedIndex(this, name, index)
				let physical = checked.name ?? name

				if (names.has(physical)) {
					throw new TypeError(`Duplicate index name "${physical}"`)
				}

				names.add(physical)
				this.indexes.set(name, checked)
			}
		}

		let columns = definition.columns
		if (columns !== undefined) {
			object(columns, 'columns')

			let mapped: Record<string, string> = Object.create(null)

			for (let [field, name] of Object.entries(columns)) {
				if (!this.columns.has(field)) {
					throw new TypeError(`Unknown field "${field}" in column mapping`)
				}

				if (typeof name !== 'string' || name.startsWith('__ydb_') || !name.isWellFormed()) {
					throw new TypeError(`Invalid column name for "${field}"`)
				}

				mapped[field] = name
			}

			columns = Object.freeze(mapped)
		}

		this.definition = Object.freeze({
			table: this.table,
			...(this.shorthand ? { id: id! } : { primaryKey: this.primaryKey }),
			fields: Object.freeze(fields),
			...(columns && { columns }),
			indexes: Object.freeze(Object.fromEntries(this.indexes)),
		})

		this.row = new StructType([...this.columns.keys()], [...this.columns.values()])
		this.keyPositions = this.primaryKey.map((name) => this.row.names.indexOf(name))
		this.lookup = [...this.primaryKey, ...this.defaults, ...this.vectors.keys()]

		let physical = columns
			? new Set(this.row.names.map((field) => this.columnName(field)))
			: this.columns
		if (physical.size !== this.columns.size) {
			throw new TypeError('Duplicate column names in collection')
		}

		let alias = '_search_score'
		while (physical.has(alias)) {
			alias += '_'
		}

		this.scoreAlias = quote(alias)

		// The parameter struct uses logical names even when the table uses different ones.
		let source = join(
			this.row.names.map((name) => fragment`${quote(name)}`),
			', '
		)
		let target = columns ? this.columnList(this.row.names) : source
		this.#upsert = fragment`UPSERT INTO ${this.tableId} (${target})
			SELECT ${source} FROM`
	}

	upsert(rows: List) {
		return fragment`${this.#upsert} AS_TABLE(${rows})`
	}

	columnName(field: string) {
		return this.definition.columns?.[field] ?? field
	}

	column(field: string) {
		return quote(this.columnName(field))
	}

	columnList(fields: readonly string[]) {
		return join(
			fields.map((field) => fragment`${this.column(field)}`),
			', '
		)
	}

	projection(fields: readonly string[]) {
		if (!Array.isArray(fields) || new Set(fields).size !== fields.length) {
			throw new TypeError('fields must contain unique field names')
		}

		let names = [...fields] as string[]

		for (let name of names) {
			if (!this.columns.has(name) || this.primaryKey.includes(name)) {
				throw new TypeError(
					`Unknown projection field "${name}" (primary keys are always returned)`
				)
			}
		}

		return names
	}

	index(name: string) {
		let index = this.indexes.get(name)
		if (!index) {
			throw new TypeError(`Unknown search index "${name}"`)
		}

		return index
	}

	create(ifNotExists = false) {
		let columns = Array.from(this.columns, ([name, type]) => {
			let nullable = type instanceof OptionalType

			let typeName = typeToString(base(type))
			let required = nullable ? fragment`` : fragment` NOT NULL`

			return fragment`${this.column(name)} ${unsafe(typeName)}${required}`
		})

		let clause = ifNotExists ? fragment` IF NOT EXISTS` : fragment``

		return compileFragment(
			fragment`CREATE TABLE${clause} ${this.tableId} (${join(columns, ', ')}, PRIMARY KEY (${this.columnList(this.primaryKey)}))`
		).text
	}

	createIndex(name: string) {
		let index = this.index(name)
		let fields = this.columnList([...(index.prefix ?? []), index.field])

		let settings: string[]
		let kind: string

		if (index.kind === 'vector') {
			kind = 'vector_kmeans_tree'
			let field = this.vectors.get(index.field)!
			let { parameter, name: metricName } = metric(index)

			settings = [
				`${parameter}="${metricName}"`,
				`vector_type="${vectorType(field)}"`,
				`vector_dimension=${field.dimensions}`,
			]

			if (index.levels !== undefined) {
				settings.push('levels=' + index.levels)
			}
			if (index.clusters !== undefined) {
				settings.push('clusters=' + index.clusters)
			}
		} else {
			kind = 'fulltext_relevance'
			settings = ['tokenizer=standard', 'use_filter_lowercase=' + (index.lowercase ?? true)]

			if (index.stemming) {
				settings.push('use_filter_snowball=true', 'language=' + index.stemming)
			}
		}

		// DDL settings are literals validated when the schema is declared.
		return compileFragment(
			fragment`ALTER TABLE ${this.tableId} ADD INDEX ${quote(index.name ?? name)} GLOBAL USING ${unsafe(kind)} ON (${fields}) WITH (${unsafe(settings.join(', '))})`
		).text
	}
}
