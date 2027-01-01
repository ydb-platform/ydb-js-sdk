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
import { QueryClient } from '@ydbjs/query'
import { OptionalType } from '@ydbjs/value/optional'
import { BytesType, Uint64Type, Utf8, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, test, vi } from 'vitest'

import { startClientServer } from '../../query/src/client.fixtures.ts'
import { inspectTable } from './interop.js'
import { Schema } from './schema.js'
import { TableLayout } from './storage.js'
import { mockTables } from './table.fixtures.ts'
import { describeCollection, validateDescription } from './validate.js'

function articles() {
	return new Schema({
		table: 'articles',
		primaryKey: ['id'],
		fields: {
			id: new Uint64Type(),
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

test('description reports the server state independently of the expected schema', () => {
	let table = description()
	table.indexes[0]!.status = IndexStatus.BUILDING
	table.primaryKey = ['extra']

	let actual = describeCollection('articles', table)

	expect(actual.primaryKey).toEqual(['extra'])
	expect(actual.columns[4]).toEqual({ name: 'extra', type: 'Utf8', nullable: true })
	expect(actual.columns[3]).toEqual({ name: 'embedding', type: 'String', nullable: false })

	expect(actual.indexes).toMatchObject([
		{
			name: 'semantic',
			kind: 'vector',
			status: 'building',
			columns: ['language', 'embedding'],

			vector: {
				dimensions: 3,
				type: 'float',
				metric: 'distance_cosine',
				levels: 2,
				clusters: 8,
				autoupdate: null,
			},
		},

		{
			name: 'lexical',
			kind: 'fulltext',
			status: 'ready',
			columns: ['body'],

			analyzers: [
				{
					column: 'body',
					tokenizer: 'standard',
					language: 'russian',
					lowercase: true,
					snowball: true,
				},
			],
		},
	])

	let unknown = create(DescribeTableResultSchema, {
		columns: [{ name: 'opaque' }],
		indexes: [
			{ name: 'future' },
			{ name: 'vector', type: { case: 'globalVectorKmeansTreeIndex', value: {} } },
		],
	})

	expect(describeCollection('docs', unknown)).toMatchObject({
		columns: [{ type: null, nullable: null }],
		indexes: [
			{ kind: 'unknown', status: 'unknown' },
			{ kind: 'vector', vector: { type: null, dimensions: null, metric: null } },
		],
	})
})

test('partial validation still checks the entire table and each selected index', () => {
	let schema = articles()
	let table = description()
	table.indexes.shift()

	validateDescription(schema, table, ['lexical'])
	expect(() => validateDescription(schema, table)).toThrow(/semantic.*missing/)

	table.indexes[0]!.status = IndexStatus.BUILDING
	expect(() => validateDescription(schema, table, ['lexical'])).toThrow(/lexical.*not ready/)

	validateDescription(schema, table, [])
	table.columns.pop()
	table.columns.pop()
	expect(() => validateDescription(schema, table, [])).toThrow(/embedding/)
})

test('validation matches the full-text analyzer to the physical column', () => {
	let schema = new Schema({ ...articles().definition, columns: { body: 'doc-text' } })
	let table = description()

	table.columns[2]!.name = 'doc-text'
	let index = table.indexes[1]!
	index.indexColumns = ['doc-text']

	if (index.type.case !== 'globalFulltextRelevanceIndex') {
		throw new Error('Expected a relevance index')
	}

	expect(() => validateDescription(schema, table)).toThrow(/lexical.*doc-text/)
	index.type.value.fulltextSettings!.columns[0]!.column = 'doc-text'

	expect(() => validateDescription(schema, table)).not.toThrow()
})

test('an in-flight description cannot repopulate an invalidated layout', async ({ signal }) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let tables = mockTables(server)
	let layout = new TableLayout(client, articles())

	let generation = layout.invalidate()
	let describe = vi.spyOn(tables, 'get').mockImplementationOnce(() => {
		layout.invalidate()
		return description()
	})

	expect(await layout.check(signal)).toBe(true)
	layout.remember(true, description(), generation)

	// The next lookup sees the replacement table with a Utf8 key.
	await expect(layout.checkKey(signal)).rejects.toThrow(/id.*Uint64/)
	expect(describe).toHaveBeenCalledTimes(2)
})

test('an inspected layout only opens its original table and validates the physical columns', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let tables = mockTables(server)
	let describe = vi.spyOn(tables, 'get').mockReturnValue(description())
	let snapshot = await inspectTable(client, 'articles', signal)

	let definition = {
		table: 'articles',
		primaryKey: ['id'],
		fields: {
			id: new Uint64Type(),
			language: new Utf8Type(),
			body: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 3 },
		},
	} as const

	expect(() => snapshot.open({ ...definition, table: 'other' })).toThrow(/inspected table/)
	expect(() =>
		snapshot.open({ ...definition, fields: { ...definition.fields, body: new Uint64Type() } })
	).toThrow(/body.*Uint64/)

	await using rows = snapshot.open(definition)
	expect(await rows.validateVectors(signal)).toBe(true)
	expect(describe).toHaveBeenCalledTimes(1)
})
