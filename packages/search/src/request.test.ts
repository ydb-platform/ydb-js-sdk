import { expect, test } from 'vitest'
import { OptionalType } from '@ydbjs/value/optional'
import {
	BoolType,
	DoubleType,
	Int32Type,
	Int64,
	Int64Type,
	JsonType,
	Uint32Type,
	Uint64Type,
	Utf8Type,
} from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'
import { BitVector, Float32Vector, Int8Vector, Uint8Vector } from '@ydbjs/value/vector'

import { Schema } from './schema.ts'
import { ann, fulltext, hybrid, knn } from './search.ts'
import { batch, decode } from './values.ts'

let fields = {
	id: new Uint64Type(),
	body: new Utf8Type(),
	language: new Utf8Type(),
	year: new Uint32Type(),
	price: new DoubleType(),
	published: new BoolType(),
	author: new OptionalType(new Utf8Type()),
	metadata: new JsonType(),
	vector: { vector: Float32Vector, dimensions: 3 },
}

let docs = new Schema({
	table: 'docs',
	primaryKey: ['id'],
	fields,

	indexes: {
		text: { kind: 'fulltext', field: 'body', ranking: 'bm25', stemming: 'russian' },
		scoped: { kind: 'vector', field: 'vector', distance: 'euclidean', prefix: ['language'] },
		global: { kind: 'vector', field: 'vector', similarity: 'inner_product' },
	},
})

let query = { field: 'vector', vector: [0, 1, 0], distance: 'manhattan', limit: 5 } as const

test('nested filters keep values out of YQL and preserve schema types and null tests', () => {
	let input = "ru' OR true --"

	let plan = fulltext(docs, {
		index: 'text',
		text: 'article',
		limit: 5,
		filter: {
			language: input,
			$and: [
				{ $or: [{ author: null }, { author: { ne: 'unknown' } }] },
				{ $not: { year: { in: [1999, 2000] } } },
				{ published: true, price: { gte: 0, lt: 10 } },
			],
		},
	})

	expect(plan.text).not.toContain('DECLARE')
	expect(plan.text).not.toContain(input)
	expect(plan.text).not.toContain('article')
	expect(plan.text).toMatch(
		/FulltextScore.* > 0 AND .* IS NULL.* OR .*!=.*AND \(NOT .* IN .*AND .*>=.* AND .*</
	)

	let bindings = Object.values(plan.params)

	expect(
		bindings.map((item) => {
			return typeToString(item.type)
		})
	).toEqual(['Utf8', 'Utf8', 'Utf8', 'List<Uint32>', 'Bool', 'Double', 'Double', 'Uint64'])
	expect(bindings[1]!.encode().value.value).toBe(input)

	expect(docs.createIndex('text')).toContain(
		'tokenizer=standard, use_filter_lowercase=true, use_filter_snowball=true, language=russian'
	)
})

test('filters reject ambiguous ranges, empty lists and accidental conditions on non-scalar fields', () => {
	for (let condition of [
		{ year: { gt: 1, gte: 2 } },
		{ year: { in: [] } },
		{ price: null },
		{ published: { lte: true } },
		{ language: { contains: 'a' } },
		{ metadata: { name: 1 } },
		{ vector: [0, 1, 0] },
		{},
		{ $not: {} },
		{ $or: [{ year: 2026 }, {}] },
	]) {
		expect(() => {
			knn(docs, { ...query, filter: condition })
		}).toThrow(TypeError)
	}

	let plan = knn(docs, { ...query, filter: { author: { ne: null } } })
	expect(plan.text).toContain('IS NOT NULL')
	expect(plan.text).toContain('ManhattanDistance')
	expect(plan.text).not.toContain(' VIEW ')
})

test('prefix bindings, projections and candidate budgets cannot accidentally widen a query', () => {
	let text = 'one'
	let vector = query.vector

	expect(() => {
		hybrid(docs, { text, vector, indexes: { text: 'text', vector: 'scoped' }, limit: 10 })
	}).toThrow(/same prefix/)
	expect(() => {
		hybrid(docs, { text, vector, candidates: { text: 15, vector: 0 }, limit: 10 })
	}).toThrow(/candidates/)

	expect(() => {
		fulltext(docs, { index: 'text', text: ' ', limit: 1 })
	}).toThrow(/text/)
	expect(() => {
		fulltext(docs, { index: 'text', text: 'x', prefix: { language: 'en' }, limit: 1 })
	}).toThrow(/global/)

	expect(() => {
		ann(docs, { index: 'scoped', vector: query.vector, limit: 1, prefix: { region: 'us' } })
	}).toThrow(/prefix/)
	expect(() => {
		ann(docs, { index: 'global', vector: query.vector, limit: 1, fields: ['year', 'year'] })
	}).toThrow(/fields/)

	expect(() => {
		knn(docs, { ...query, fields: ['secret'] })
	}).toThrow(/projection/)

	let plan = ann(docs, { index: 'global', vector: query.vector, limit: 1 })
	expect(plan.text).toMatch(/ORDER BY Knn::InnerProductSimilarity.* DESC/)
	expect(plan.names).not.toContain('vector')
})

test('invalid definitions fail before creating tables or building indexes', () => {
	let def = { table: 'docs', fields, primaryKey: ['id'] }
	let index = { kind: 'vector', field: 'vector', similarity: 'cosine' } as const

	for (let prefix of [['year', 'year'], ['metadata'], ['author'], ['missing']]) {
		expect(() => {
			return new Schema({ ...def, indexes: { bad: { ...index, prefix } } })
		}).toThrow(/prefix/)
	}

	expect(() => {
		return new Schema({ ...def, indexes: { bad: { ...index, clusters: 1 } } })
	}).toThrow(/cluster/)
	expect(() => {
		return new Schema({ ...def, indexes: { bad: { ...index, field: 'body' } } })
	}).toThrow(/vector field/)

	expect(() => {
		return new Schema({
			...def,
			indexes: { bad: { kind: 'fulltext', field: 'year', ranking: 'bm25' } },
		})
	}).toThrow(/Utf8/)

	expect(() => {
		return new Schema({ ...def, indexes: { 'bad"index': index } })
	}).toThrow(/index name/)
	expect(() => {
		return new Schema({ ...def, fields: { ...fields, __ydb_score: new Int32Type() } })
	}).toThrow(/Reserved/)

	expect(() => {
		return new Schema({
			...def,
			fields: { ...fields, vector: { vector: Float32Vector, dimensions: 0 } },
		})
	}).toThrow(/dimensions/)
})

test('packed integer and bit columns round-trip without treating a Uint8Array view as a wire buffer', () => {
	let schema = new Schema({
		table: 'vectors',
		primaryKey: ['id'],
		fields: {
			id: new Int64Type(),
			signed: { vector: Int8Vector, dimensions: 2 },
			unsigned: { vector: Uint8Vector, dimensions: 2 },
			bits: { vector: BitVector, dimensions: 2 },
		},

		indexes: {
			s: { kind: 'vector', field: 'signed', distance: 'euclidean' },
			u: { kind: 'vector', field: 'unsigned', distance: 'manhattan' },
			b: { kind: 'vector', field: 'bits', similarity: 'cosine' },
		},
	})

	let row = {
		id: new Int64(-12n),
		signed: [-1, 2],
		unsigned: new Uint8Array([99, 255, 1, 99]).subarray(1, 3),
		bits: [1, 0],
	}

	let encoded = batch(schema, [row])
	let values = encoded.items[0]!.items.map((item) => {
		return item.encode().value.value
	})

	expect(decode(schema, schema.row.names, values, 0)).toEqual({
		id: -12n,
		signed: Int8Array.of(-1, 2),
		unsigned: Uint8Array.of(255, 1),
		bits: Uint8Array.of(1, 0),
	})

	expect(schema.createIndex('s')).toContain('vector_type="int8"')
	expect(schema.createIndex('u')).toContain('vector_type="uint8"')
	expect(schema.createIndex('b')).toContain('vector_type="bit"')

	expect(() => {
		batch(schema, [{ ...row, bits: [0, 0] }])
	}).toThrow(/nonzero/)
	expect(() => {
		batch(schema, [{ ...row, unsigned: [256, 1] }])
	}).toThrow(/unsigned/)
})

test('only unambiguous indexes can be omitted and hybrid budgets follow the requested limit', () => {
	let request = { text: 'one', vector: query.vector, limit: 3 }
	let plan = hybrid(docs, request)

	expect(plan.text).toContain('("text", "global") AS Indexes')
	expect(plan.text).toContain('(30, 30) AS Limits')
	expect(fulltext(docs, { text: 'one', limit: 1 }).text).toContain('VIEW `text`')

	expect(() => {
		ann(docs, { vector: query.vector, limit: 1 })
	}).toThrow(/Specify index/)

	let ambiguous = new Schema({
		...docs.definition,
		indexes: {
			...Object.fromEntries(docs.indexes),
			another: { kind: 'fulltext', field: 'language' },
		},
	})

	expect(() => {
		hybrid(ambiguous, request)
	}).toThrow(/Specify indexes/)

	let explicit = hybrid(ambiguous, {
		...request,
		indexes: { text: 'another', vector: 'global' },
		candidates: { text: 10, vector: 15 },
		fusion: { kind: 'rrf', weights: { text: 1, vector: 0.5 } },
	})

	expect(explicit.text).toContain('("another", "global") AS Indexes')
	expect(explicit.text).toContain('(10, 15) AS Limits, (1, 0.5) AS Weights')

	for (let text of [NaN, Infinity, -1, 0, '0) AS Weights' as unknown as number]) {
		expect(() => {
			hybrid(docs, { ...request, fusion: { kind: 'rrf', weights: { text, vector: 0 } } })
		}).toThrow(/weights/)
	}
})

test('MMR validates its bounded pool and cosine query before requesting a session', () => {
	for (let mmr of [
		{ fetchK: 4 },
		{ fetchK: 257 },
		{ fetchK: 5.5 },
		{ fetchK: 5, lambda: -0.1 },
		{ fetchK: 5, lambda: 1.1 },
		{ fetchK: 5, lambda: NaN },
		{ fetchK: 5, extra: 0 },
	]) {
		expect(() => knn(docs, { ...query, mmr })).toThrow(/mmr/)
	}

	expect(() => knn(docs, { ...query, vector: [0, 0, 0], mmr: { fetchK: 5 } })).toThrow(/nonzero/)
	let plan = knn(docs, { ...query, fields: ['body'], mmr: { fetchK: 17, lambda: 0.37 } })
	expect(
		Object.values(plan.params).filter((value) => value instanceof Float32Vector)
	).toHaveLength(1)
	expect(plan.names).toEqual(['body'])
	expect(plan.text).not.toContain('0.37')
	expect(Object.values(plan.params).map((value) => value.encode().value.value)).toEqual(
		expect.arrayContaining([0.37, 17n, 5n])
	)
})

test('mapped names are quoted as one identifier and cannot shadow score aliases', () => {
	let columns = { id: 'key-name', body: 'doc`text', vector: '_search_score' }
	let schema = new Schema({ ...docs.definition, columns })

	columns.id = 'changed'
	expect(schema.definition.columns?.id).toBe('key-name')
	expect(Object.isFrozen(schema.definition.columns)).toBe(true)
	expect(docs.definition).not.toHaveProperty('columns')

	let plan = knn(schema, { ...query, fields: ['body'], filter: { id: 2n } })

	expect(plan.text).toContain('SELECT `key-name`, Knn::ManhattanDistance(`_search_score`')
	expect(plan.text).toContain(' AS `_search_score_`, `doc``text`')
	expect(plan.text).toContain('`key-name` = $p')
	expect(plan.names).toEqual(['body'])

	expect(schema.createIndex('text')).toContain('ON (`doc``text`)')
	expect(schema.createIndex('scoped')).toContain('ON (`language`, `_search_score`)')
})

test('column mapping rejects unknown fields, invalid identifiers and physical collisions', () => {
	for (let columns of [
		{ missing: 'col' },
		{ id: 'body' },
		{ id: 'name', body: 'name' },
		{ body: '' },
		{ body: '\x00' },
		{ vector: '__ydb_synthetic' },
		{ id: '\uD800' },
	]) {
		expect(() => new Schema({ ...docs.definition, columns })).toThrow(TypeError)
	}
})

test('physical names select the same indexes in DDL, VIEW and HybridRank', () => {
	let lexical = { kind: 'fulltext', field: 'body', name: 'text_index' } as const
	let semantic = {
		kind: 'vector',
		field: 'vector',
		name: 'vector_index',
		similarity: 'cosine',
	} as const
	let schema = new Schema({
		table: 'docs',
		primaryKey: ['id'],
		fields: { ...fields, id: new Utf8Type() },
		indexes: { lexical, semantic },
	})

	expect(schema.createIndex('lexical')).toContain('ADD INDEX `text_index`')
	expect(fulltext(schema, { text: 'backup', limit: 1 }).text).toContain('VIEW `text_index`')
	expect(hybrid(schema, { text: 'backup', vector: [1, 0, 0], limit: 1 }).text).toContain(
		'("text_index", "vector_index") AS Indexes'
	)

	for (let name of ['bad"name', 'text_index']) {
		expect(
			() =>
				new Schema({
					table: 'docs',
					primaryKey: ['id'],
					fields: { ...fields, id: new Utf8Type() },
					indexes: { lexical, semantic: { ...semantic, name } },
				})
		).toThrow(/index name/)
	}
})

test('HybridRank uses the same physical names that passed schema validation', () => {
	let names = ['text_index', 'text_index', 'different"index']
	let columns = ['doc-title', 'wrong-column']

	let schema = new Schema({
		table: 'docs',
		primaryKey: ['id'],
		fields: { ...fields, id: new Utf8Type() },
		columns: {
			get body() {
				return columns.shift()!
			},
		},
		indexes: {
			lexical: {
				kind: 'fulltext',
				field: 'body',
				get name() {
					return names.shift()!
				},
			},
			semantic: { kind: 'vector', field: 'vector', similarity: 'cosine' },
		},
	})

	let plan = hybrid(schema, { text: 'backup', vector: [1, 0, 0], limit: 1 })

	expect(plan.text).toContain('("text_index", "semantic") AS Indexes')
	expect(plan.text).toContain('FulltextScore(`doc-title`')
	expect(names).toHaveLength(2)
	expect(columns).toHaveLength(1)
})
