import { equals } from '@bufbuild/protobuf'
import {
	type DescribeTableResult,
	TableIndexDescription_Status as IndexStatus,
	VectorIndexSettings_Metric as Metric,
	StoreType,
	type TableIndexDescription,
	FulltextIndexSettings_Tokenizer as Tokenizer,
	VectorIndexSettings_VectorType as VectorType,
} from '@ydbjs/api/table'
import { Type_PrimitiveTypeId as PrimitiveId, TypeSchema } from '@ydbjs/api/value'
import type { QueryPart } from '@ydbjs/query'
import { OptionalType } from '@ydbjs/value/optional'
import { Json, PrimitiveType } from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'

import type { Schema } from './schema.js'
import { type TableLayout, checkColumn, checkPrimaryKey, checkVectors } from './storage.js'
import { validateIndex } from './validate-index.js'

type IndexDescription = {
	name: string
	columns: string[]
	status: 'ready' | 'building' | 'unknown'
} & (
	| {
			kind: 'vector'
			vector: {
				dimensions: number | null
				type: string | null
				levels: number | null
				clusters: number | null
				metric: string | null
				autoupdate: boolean | null
			}
	  }
	| {
			kind: 'fulltext' | 'plainFulltext'
			analyzers: {
				column: string | null
				tokenizer: string | null
				lowercase: boolean | null
				snowball: boolean | null
				language: string | null
			}[]
	  }
	| { kind: 'other' | 'unknown' }
)

export type CollectionDescription = {
	table: string
	primaryKey: string[]
	columns: { name: string; type: string | null; nullable: boolean | null }[]
	indexes: IndexDescription[]
}

function describeIndex(index: TableIndexDescription): IndexDescription {
	let common = {
		name: index.name,
		columns: index.indexColumns,
		status:
			index.status === IndexStatus.READY
				? 'ready'
				: index.status === IndexStatus.BUILDING
					? 'building'
					: 'unknown',
	} as const

	switch (index.type.case) {
		case 'globalVectorKmeansTreeIndex': {
			let tree = index.type.value.vectorSettings
			let settings = tree?.settings

			return {
				...common,
				kind: 'vector',
				vector: {
					dimensions: settings?.vectorDimension ?? null,
					levels: tree?.levels ?? null,
					clusters: tree?.clusters ?? null,
					type: settings?.vectorType
						? (VectorType[settings.vectorType]?.toLowerCase() ?? null)
						: null,
					metric: settings?.metric
						? (Metric[settings.metric]?.toLowerCase() ?? null)
						: null,
					autoupdate: tree?.autoupdate ?? null,
				},
			}
		}

		case 'globalFulltextRelevanceIndex':
		case 'globalFulltextPlainIndex': {
			let columns = index.type.value.fulltextSettings?.columns ?? []

			return {
				...common,
				kind:
					index.type.case === 'globalFulltextRelevanceIndex'
						? 'fulltext'
						: 'plainFulltext',
				analyzers: columns.map(({ column, analyzers }) => {
					return {
						column: column ?? null,
						tokenizer: analyzers?.tokenizer
							? (Tokenizer[analyzers.tokenizer]?.toLowerCase() ?? null)
							: null,
						lowercase: analyzers?.useFilterLowercase ?? null,
						snowball: analyzers?.useFilterSnowball ?? null,
						language: analyzers?.language ?? null,
					}
				}),
			}
		}

		case undefined:
			return { ...common, kind: 'unknown' }
		default:
			return { ...common, kind: 'other' }
	}
}

export function describeCollection(
	table: string,
	result: DescribeTableResult
): CollectionDescription {
	return {
		table,
		primaryKey: result.primaryKey,

		columns: result.columns.map((column) => {
			let wire = column.type?.type
			let item = wire?.case === 'optionalType' ? wire.value.item?.type : wire
			let id = item?.case === 'typeId' ? item.value : undefined
			let type = id && PrimitiveId[id] ? typeToString(new PrimitiveType(id)) : null

			let nullable = wire?.case ? wire.case === 'optionalType' : null
			if (wire?.case === 'pgType') {
				nullable = column.notNull === undefined ? null : !column.notNull
			}

			return { name: column.name, type, nullable }
		}),

		indexes: result.indexes.map(describeIndex),
	}
}

// Lookups include the key in names; search returns the key, an optional score and the projection.
export function checkProjection(
	schema: Schema,
	part: QueryPart<unknown[]>,
	names: readonly string[],
	scored?: boolean
) {
	if (!part.rows.length) return

	let keySize = scored === undefined ? 0 : schema.primaryKey.length
	let offset = keySize + (scored ? 1 : 0)
	if (part.columns.length !== offset + names.length) {
		throw new Error('Result columns do not match the requested projection')
	}

	for (let i = 0; i < part.columns.length; i++) {
		if (scored && i === keySize) continue

		let name = i < keySize ? schema.primaryKey[i]! : names[i - offset]!
		let type = part.columns[i]!.type
		checkColumn(schema, name, type)

		let nullableColumn = type?.type.case === 'optionalType'
		let nullableField = schema.columns.get(name) instanceof OptionalType

		if (nullableColumn === nullableField) continue

		if (nullableColumn) {
			requireValues(part.rows, i, schema.columnName(name))
		} else if (schema.nullableJson.has(name)) {
			preserveJsonNull(part.rows, i)
		}
	}
}

// A null decoded from Json NOT NULL can only be the JSON literal.
function preserveJsonNull(rows: unknown[][], column: number) {
	for (let row of rows) {
		if (row[column] === null) row[column] = new Json('null')
	}
}

function requireValues(rows: unknown[][], column: number, name: string) {
	for (let row of rows) {
		let value = row[column]
		if (value === null) {
			throw new Error(`Required column "${name}" contains SQL NULL`)
		}

		// decodePart wraps a present JSON null to distinguish it from SQL NULL.
		if (value instanceof Json) row[column] = null
	}
}

export function validateLayout(
	layout: TableLayout,
	table: DescribeTableResult,
	generation: number,
	indexes?: Iterable<string>
) {
	let verified = validateDescription(layout.schema, table, indexes)
	layout.remember(verified, table, generation, true)
}

export function validateDescription(
	schema: Schema,
	table: DescribeTableResult,
	names: Iterable<string> = schema.indexes.keys()
): boolean {
	if (table.storeType === StoreType.COLUMN) {
		throw new Error(`Search requires a row-oriented table, got "${schema.table}".`)
	}

	checkPrimaryKey(schema, table)

	let columns = new Map(table.columns.map((column) => [column.name, column]))

	for (let [field, expected] of schema.columns) {
		let name = schema.columnName(field)
		let column = columns.get(name)

		if (!column?.type || !equals(TypeSchema, column.type, expected.encode())) {
			throw new Error(
				`Table "${schema.table}" requires column "${name}" of type ${typeToString(expected)}.`
			)
		}

		columns.delete(name)
	}

	for (let column of columns.values()) {
		// YDB encodes ordinary nullable columns as Optional. Only PG needs the separate flag.
		let required =
			column.type?.type.case === 'pgType'
				? column.notNull
				: column.type?.type.case !== 'optionalType'

		if (required && !column.defaultValue.case) {
			throw new Error(
				`Table "${schema.table}" requires undeclared column "${column.name}" without a default.`
			)
		}
	}

	let indexes = new Map(table.indexes.map((index) => [index.name, index]))

	for (let name of names) {
		let expected = schema.index(name)
		validateIndex(schema, name, indexes.get(expected.name ?? name))
	}

	return checkVectors(schema, table)
}
