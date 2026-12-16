import { Uint64, Utf8 } from '@ydbjs/value/primitive'
import { Parameters, filter, prefix } from './filter.js'
import { type Schema, metric, options, positive, quote } from './schema.js'
import type { Metric } from './types.js'
import { vector } from './values.js'

type Common = { limit: number; select?: readonly string[] | undefined }
type Text = { index: string; text: string }
type Ann = { index: string; vector: unknown; searchTopSize?: number }
type Exact = { field: string; vector: unknown; filter?: unknown } & Metric
type Hybrid = {
	text: Text & { candidates: number }
	vector: Ann & { candidates: number }
	prefix?: unknown
	candidateFilter?: unknown
	fusion?: { kind: 'rrf' }
}

let common = ['select', 'limit']

function vectorScore(
	schema: Schema,
	params: Parameters,
	field: string,
	input: unknown,
	settings: Metric
) {
	let spec = schema.vectors.get(field)
	if (!spec) {
		throw new TypeError(`Unknown vector field "${field}"`)
	}
	let { fn, name, order } = metric(settings)
	let target = params.add(vector(spec, input, name === 'cosine'))
	return { expression: `Knn::${fn}(${quote(field)}, ${target})`, order }
}

function textScore(field: string, input: string, params: Parameters) {
	if (typeof input !== 'string' || !input.trim()) {
		throw new TypeError('Expected non-empty search text')
	}
	return `FulltextScore(${quote(field)}, ${params.add(new Utf8(input))})`
}

function pragma(size?: number) {
	return size === undefined
		? ''
		: `PRAGMA ydb.KMeansTreeSearchTopSize = "${positive(size, 'searchTopSize', 4294967295)}";\n`
}

type Plan = {
	score?: string
	order: string
	conditions: string[]
	view?: string
	pragma?: string
}

function select(schema: Schema, params: Parameters, request: Common, plan: Plan) {
	let fields = request.select === undefined ? schema.defaults : request.select
	if (!Array.isArray(fields) || new Set(fields).size !== fields.length) {
		throw new TypeError('select must contain unique field names')
	}
	let names = [...fields] as string[]
	let columns = ['`id`']
	if (plan.score) {
		columns.push(plan.score + ' AS ' + schema.scoreAlias)
	}
	for (let name of names) {
		if (!schema.columns.has(name) || name === 'id') {
			throw new TypeError(`Unknown projection field "${name}" (id is always returned)`)
		}
		columns.push(quote(name))
	}
	let from = quote(schema.table) + (plan.view ? ' VIEW ' + quote(plan.view) : '')
	let where = plan.conditions.length ? ' WHERE ' + plan.conditions.join(' AND ') : ''
	let limit = params.add(new Uint64(BigInt(positive(request.limit, 'limit', 4096))))
	let sql = `${plan.pragma ?? ''}${params.declarations()}
 SELECT ${columns.join(', ')} FROM ${from}${where}
 ORDER BY ${plan.order} LIMIT ${limit}`
	return { sql, names, parameters: params.values, scored: plan.score !== undefined }
}

export function knn(schema: Schema, request: Common & Exact) {
	options(request, [...common, 'vector', 'field', 'distance', 'similarity', 'filter'], 'knn')
	let params = new Parameters()
	let { expression, order } = vectorScore(schema, params, request.field, request.vector, request)
	let conditions = request.filter === undefined ? [] : [filter(schema, params, request.filter)]
	// Cosine similarity in YDB is 1 for a zero norm, including rows written by other clients.
	if (request.distance === 'cosine' || request.similarity === 'cosine') {
		let column = quote(request.field)
		conditions.push(`Knn::InnerProductSimilarity(${column}, ${column}) > 0`)
	}
	return select(schema, params, request, {
		score: expression,
		order: expression + ' ' + order,
		conditions,
	})
}

export function ann(schema: Schema, request: Common & Ann & { prefix?: unknown }) {
	options(request, [...common, 'vector', 'index', 'searchTopSize', 'prefix'], 'ann')
	let index = schema.index(request.index)
	if (index.kind !== 'vector') {
		throw new TypeError('ann requires a vector index')
	}
	let params = new Parameters()
	let conditions = prefix(schema, params, index.prefix ?? [], request.prefix)
	let { expression, order } = vectorScore(schema, params, index.field, request.vector, index)
	// The prefixed k-means rewrite needs the Knn expression itself as the sort key.
	return select(schema, params, request, {
		score: expression,
		order: expression + ' ' + order,
		conditions,
		view: request.index,
		pragma: pragma(request.searchTopSize),
	})
}

export function fulltext(
	schema: Schema,
	request: Common & Text & { prefix?: unknown; filter?: unknown }
) {
	options(request, [...common, 'text', 'index', 'prefix', 'filter'], 'fulltext')
	let index = schema.index(request.index)
	if (index.kind !== 'fulltext') {
		throw new TypeError('fulltext requires a full-text index')
	}
	let params = new Parameters()
	let score = textScore(index.field, request.text, params)
	let conditions = prefix(schema, params, index.prefix ?? [], request.prefix)
	conditions.push(score + ' > 0')
	if (request.filter !== undefined) {
		conditions.push(
			filter(schema, params, request.filter, [...(index.prefix ?? []), index.field])
		)
	}
	return select(schema, params, request, {
		score,
		order: schema.scoreAlias + ' DESC',
		conditions,
		view: request.index,
	})
}

export function hybrid(schema: Schema, request: Common & Hybrid) {
	options(request, [...common, 'text', 'vector', 'prefix', 'candidateFilter', 'fusion'], 'hybrid')
	options(request.text, ['index', 'text', 'candidates'], 'text branch')
	options(request.vector, ['index', 'vector', 'searchTopSize', 'candidates'], 'vector branch')
	if (request.fusion !== undefined) {
		options(request.fusion, ['kind'], 'fusion')
		if (request.fusion.kind !== 'rrf') {
			throw new TypeError('Only RRF fusion is supported')
		}
	}
	let text = schema.index(request.text.index)
	let semantic = schema.index(request.vector.index)
	if (text.kind !== 'fulltext' || semantic.kind !== 'vector') {
		throw new TypeError('hybrid requires full-text and vector indexes')
	}
	let keys = text.prefix ?? []
	let other = semantic.prefix ?? []
	if (
		keys.length !== other.length ||
		keys.some((key) => {
			return !other.includes(key)
		})
	) {
		throw new TypeError('Both hybrid indexes must have the same prefix fields')
	}
	let params = new Parameters()
	let conditions = prefix(schema, params, keys, request.prefix)
	if (request.candidateFilter !== undefined) {
		conditions.push(filter(schema, params, request.candidateFilter, [...keys, text.field]))
	}
	let relevance = textScore(text.field, request.text.text, params)
	let { expression } = vectorScore(
		schema,
		params,
		semantic.field,
		request.vector.vector,
		semantic
	)
	let lexicalCount = positive(request.text.candidates, 'text.candidates', 65536)
	let vectorCount = positive(request.vector.candidates, 'vector.candidates', 65536)
	// Indexes and Limits are literal tuples in YQL. Explicit pools allow LIMIT to be a parameter.
	let order = `HybridRank(${relevance}, ${expression}, "rrf" AS Mode,
  ("${request.text.index}", "${request.vector.index}") AS Indexes,
  (${lexicalCount}, ${vectorCount}) AS Limits)`
	return select(schema, params, request, {
		order,
		conditions,
		pragma: pragma(request.vector.searchTopSize),
	})
}
