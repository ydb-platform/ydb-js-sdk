import { create } from '@bufbuild/protobuf'
import {
	DescribeTableResultSchema,
	GlobalFulltextPlainIndexSchema,
	TableIndexDescription_Status as IndexStatus,
	VectorIndexSettings_Metric as Metric,
	StoreType,
	FulltextIndexSettings_Tokenizer as Tokenizer,
	VectorIndexSettings_VectorType as VectorType,
} from '@ydbjs/api/table'
import { TypedValueSchema } from '@ydbjs/api/value'
import { OptionalType } from '@ydbjs/value/optional'
import { BytesType, Uint64Type, Utf8, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, test } from 'vitest'

import { Schema } from './schema.js'
import { validateDescription } from './validate.js'

function articles() {
	return new Schema({
		table: 'articles',
		id: new Uint64Type(),
		fields: {
			language: new Utf8Type(),
			body: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 3 },
		},
		indexes: {
			semantic: {
				kind: 'vector',
				field: 'embedding',
				prefix: ['language'],
				distance: 'cosine',
			},
			lexical: { kind: 'fulltext', field: 'body', ranking: 'bm25', stemming: 'russian' },
		},
	})
}

function description() {
	return create(DescribeTableResultSchema, {
		primaryKey: ['id'],
		columns: [
			{ name: 'id', type: new Uint64Type().encode(), notNull: true },
			{ name: 'language', type: new Utf8Type().encode(), notNull: true },
			{ name: 'body', type: new Utf8Type().encode(), notNull: true },
			{ name: 'embedding', type: new BytesType().encode(), notNull: true },
			{ name: 'extra', type: new OptionalType(new Utf8Type()).encode() },
		],
		indexes: [
			{
				name: 'semantic',
				status: IndexStatus.READY,
				indexColumns: ['language', 'embedding'],
				type: {
					case: 'globalVectorKmeansTreeIndex',
					value: {
						vectorSettings: {
							levels: 2,
							clusters: 8,
							settings: {
								metric: Metric.DISTANCE_COSINE,
								vectorType: VectorType.FLOAT,
								vectorDimension: 3,
							},
						},
					},
				},
			},
			{
				name: 'lexical',
				status: IndexStatus.READY,
				indexColumns: ['body'],
				type: {
					case: 'globalFulltextRelevanceIndex',
					value: {
						fulltextSettings: {
							columns: [
								{
									column: 'body',
									analyzers: {
										tokenizer: Tokenizer.STANDARD,
										useFilterLowercase: true,
										useFilterSnowball: true,
										language: 'russian',
									},
								},
							],
						},
					},
				},
			},
		],
	})
}

test('validation accepts the declared fields and ready indexes alongside extra optional columns', () => {
	expect(() => validateDescription(articles(), description())).not.toThrow()
})

test('validation rejects a different primary key, column store, or incompatible nullability', () => {
	let schema = articles()
	let table = description()
	table.primaryKey.push('language')
	expect(() => validateDescription(schema, table)).toThrow(/primary key/)

	table = description()
	table.storeType = StoreType.COLUMN
	expect(() => validateDescription(schema, table)).toThrow(/row-oriented/)

	table = description()
	table.columns[2]!.type = new OptionalType(new Utf8Type()).encode()
	expect(() => validateDescription(schema, table)).toThrow(/body.*Utf8/)

	table = description()
	table.columns[4]!.type = new Utf8Type().encode()
	expect(() => validateDescription(schema, table)).toThrow(/extra.*default/)

	let value = new Utf8('draft')
	table.columns[4]!.defaultValue = {
		case: 'fromLiteral',
		value: create(TypedValueSchema, { type: value.type.encode(), value: value.encode() }),
	}
	expect(() => validateDescription(schema, table)).not.toThrow()
})

test('validation requires the declared index to be ready and have the exact prefix', () => {
	let schema = articles()
	let table = description()
	let index = table.indexes[0]!
	index.indexColumns.reverse()
	expect(() => validateDescription(schema, table)).toThrow(/semantic.*language.*embedding/)

	index.status = IndexStatus.BUILDING
	expect(() => validateDescription(schema, table)).toThrow(/semantic.*not ready/)
	table.indexes.shift()
	expect(() => validateDescription(schema, table)).toThrow(/semantic.*missing/)
})

test('validation distinguishes frozen trees, vector format, dimensions and score direction', () => {
	let schema = articles()
	let table = description()
	let type = table.indexes[0]!.type
	if (type.case !== 'globalVectorKmeansTreeIndex') {
		throw new Error('Expected a vector index')
	}

	let tree = type.value.vectorSettings!
	tree.autoupdate = false
	expect(() => validateDescription(schema, table)).toThrow(/autoupdate/)
	tree.autoupdate = true
	tree.settings!.vectorType = VectorType.INT8
	expect(() => validateDescription(schema, table)).toThrow(/float/)
	tree.settings!.vectorType = VectorType.FLOAT
	tree.settings!.vectorDimension = 4
	expect(() => validateDescription(schema, table)).toThrow(/3-dimensional/)
	tree.settings!.vectorDimension = 3
	tree.settings!.metric = Metric.SIMILARITY_COSINE
	expect(() => validateDescription(schema, table)).toThrow(/distance=cosine/)
})

test('validation rejects plain full-text indexes and incompatible BM25 analyzers', () => {
	let schema = articles()
	let table = description()
	let index = table.indexes[1]!
	if (index.type.case !== 'globalFulltextRelevanceIndex') {
		throw new Error('Expected a relevance index')
	}

	let analyzer = index.type.value.fulltextSettings!.columns[0]!.analyzers!
	analyzer.language = 'english'
	expect(() => validateDescription(schema, table)).toThrow(/lexical.*analyzer/)
	analyzer.language = 'russian'
	analyzer.useFilterLowercase = false
	expect(() => validateDescription(schema, table)).toThrow(/lexical.*analyzer/)

	index.type = { case: 'globalFulltextPlainIndex', value: create(GlobalFulltextPlainIndexSchema) }
	expect(() => validateDescription(schema, table)).toThrow(/fulltext_relevance/)
})
