import { identifier } from '@ydbjs/query'
import type { Type } from '@ydbjs/value'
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
	if (typeof name !== 'string' || !name.trim() || /\p{Cc}/u.test(name)) {
		throw new TypeError('Expected a non-empty table, column or index name')
	}

	return identifier(name).toString()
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

function checkedIndex(schema: Schema, name: string, index: Index): Index {
	// HybridRank takes string literals for index names, unlike VIEW and ADD INDEX.
	if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name)) {
		throw new TypeError(`Invalid search index name "${name}"`)
	}

	let common = ['kind', 'field', 'prefix']
	options(
		index,
		common.concat(
			index?.kind === 'vector'
				? ['distance', 'similarity', 'levels', 'clusters']
				: ['ranking', 'tokenizer', 'lowercase', 'stemming']
		),
		name
	)

	let prefix = index.prefix
	if (prefix !== undefined) {
		if (!Array.isArray(prefix) || !prefix.length || new Set(prefix).size !== prefix.length) {
			throw new TypeError(`Invalid prefix for ${name}`)
		}

		for (let key of prefix) {
			let type = schema.columns.get(key)

			if (
				key === 'id' ||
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

	return Object.freeze(prefix ? { ...index, prefix: Object.freeze([...prefix]) } : { ...index })
}

export class Schema {
	readonly definition: { table: string; id: Key; fields: Fields; indexes: Indexes }
	readonly table: string

	readonly columns = new Map<string, Type>()
	readonly vectors = new Map<string, VectorField>()
	readonly indexes = new Map<string, Index>()

	readonly nullableJson = new Set<string>()
	readonly cosine = new Set<string>()

	readonly row: StructType
	readonly idPosition: number
	readonly upsertSql: string
	readonly scoreAlias: string

	readonly id: Key
	readonly defaults: string[] = []

	constructor(definition: { table: string; id: Key; fields: Fields; indexes?: Indexes }) {
		options(definition, ['id', 'table', 'fields', 'indexes'], 'collection')
		this.table = definition.table
		quote(this.table)

		if (!keyType(definition.id)) {
			throw new TypeError(
				'id must be a Utf8 or integer key type from the shared @ydbjs/value installation'
			)
		}

		this.id = definition.id
		this.columns.set('id', this.id)

		let fields: Fields = Object.create(null)
		object(definition.fields, 'fields')

		for (let [name, field] of Object.entries(definition.fields)) {
			quote(name)
			if (name === 'id' || name.startsWith('$') || name.startsWith('__ydb_')) {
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
				this.defaults.push(name)
			}
		}

		if (this.columns.size === 1) {
			throw new TypeError('A collection requires at least one field')
		}

		if (definition.indexes !== undefined) {
			object(definition.indexes, 'indexes')

			for (let [name, index] of Object.entries(definition.indexes)) {
				this.indexes.set(name, checkedIndex(this, name, index))
			}
		}

		this.definition = Object.freeze({
			table: this.table,
			id: this.id,
			fields: Object.freeze(fields),
			indexes: Object.freeze(Object.fromEntries(this.indexes)),
		})

		this.row = new StructType([...this.columns.keys()], [...this.columns.values()])
		this.idPosition = this.row.names.indexOf('id')

		let alias = '_search_score'
		while (this.columns.has(alias)) {
			alias += '_'
		}

		this.scoreAlias = quote(alias)

		let columns = this.row.names.map(quote).join(', ')
		this.upsertSql = `UPSERT INTO ${quote(this.table)} (${columns})
			SELECT ${columns} FROM AS_TABLE($rows)`
	}

	columnName(field: string) {
		return field
	}

	column(field: string) {
		return quote(this.columnName(field))
	}

	projection(fields: readonly string[]) {
		if (!Array.isArray(fields) || new Set(fields).size !== fields.length) {
			throw new TypeError('fields must contain unique field names')
		}

		let names = [...fields] as string[]

		for (let name of names) {
			if (!this.columns.has(name) || name === 'id') {
				throw new TypeError(`Unknown projection field "${name}" (id is always returned)`)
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

	create() {
		let columns = Array.from(this.columns, ([name, type]) => {
			let nullable = type instanceof OptionalType

			return (
				quote(name) +
				' ' +
				typeToString(type instanceof OptionalType ? type.itemType : type) +
				(nullable ? '' : ' NOT NULL')
			)
		})

		return `CREATE TABLE ${quote(this.table)} (${columns.join(', ')}, PRIMARY KEY (\`id\`))`
	}

	createIndex(name: string) {
		let index = this.index(name)
		let fields = [...(index.prefix ?? []), index.field].map(quote)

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

		return `ALTER TABLE ${quote(this.table)} ADD INDEX ${quote(name)} GLOBAL USING ${kind} ON (${fields.join(', ')}) WITH (${settings.join(', ')})`
	}
}
