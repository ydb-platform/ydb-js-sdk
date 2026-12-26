import { Double, Uint64, Utf8 } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { Parameters, filter, prefix } from './filter.js'
import { diversify } from './mmr.js'
import { type Schema, metric, options, positive, quote } from './schema.js'
import type { Branches, Fusion, Index, Metric, Mmr } from './types.js'
import { vector as encodeVector, maxCosineSquaredNorm, minCosineSquaredNorm } from './values.js'

type Common = { limit: number; mmr?: Mmr; fields?: readonly string[] | undefined }
type Text = { index?: string; text: string }
type Ann = { index?: string; vector: unknown; searchTopSize?: number }
type Exact = { field: string; vector: unknown; filter?: unknown } & Metric

type Hybrid = {
	text: string
	vector: unknown
	indexes?: Branches<string>
	candidates?: Branches<number>
	searchTopSize?: number
	prefix?: unknown
	candidateFilter?: unknown
	fusion?: Fusion
}

let common = ['fields', 'limit']

function resolve(schema: Schema, kind: Index['kind'], name?: string) {
	if (name !== undefined) {
		return name
	}

	let found: string | undefined
	for (let [key, index] of schema.indexes) {
		if (index.kind === kind) {
			if (found !== undefined) {
				throw new TypeError(`Specify index when several ${kind} indexes are declared`)
			}

			found = key
		}
	}

	if (!found) {
		throw new TypeError(`No ${kind} index declared`)
	}

	return found
}

function vectorScore(
	schema: Schema,
	params: Parameters,
	field: string,
	input: unknown,
	settings: Metric,
	diverse: boolean
) {
	let spec = schema.vectors.get(field)

	if (!spec) {
		throw new TypeError(`Unknown vector field "${field}"`)
	}

	let { fn, name, order } = metric(settings)
	let target = params.add(encodeVector(spec, input, diverse || name === 'cosine'))

	return { expression: `Knn::${fn}(${schema.column(field)}, ${target})`, order, target, field }
}

function textScore(column: string, input: string, params: Parameters) {
	if (typeof input !== 'string' || !input.trim()) {
		throw new TypeError('Expected non-empty search text')
	}

	return `FulltextScore(${column}, ${params.add(new Utf8(input))})`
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
	vector?: { field: string; target: string }
}

function select(schema: Schema, params: Parameters, request: Common, plan: Plan) {
	let fields = request.fields === undefined ? schema.defaults : request.fields
	let names = schema.projection(fields)

	let from = quote(schema.table) + (plan.view ? ' VIEW ' + quote(plan.view) : '')
	let where = plan.conditions.length ? ' WHERE ' + plan.conditions.join(' AND ') : ''
	let limit = params.add(new Uint64(BigInt(positive(request.limit, 'limit', 4096))))
	let source = `FROM ${from}${where} ORDER BY ${plan.order}`

	if (request.mmr !== undefined && plan.vector) {
		let sql = diversify(schema, params, {
			source,
			names,
			vector: plan.vector,
			score: plan.score,
			limit,
			count: request.limit,
			mmr: request.mmr,
		})

		return {
			sql: (plan.pragma ?? '') + sql,
			names,
			parameters: params.values,
			scored: plan.score !== undefined,
		}
	}

	let columns = [schema.column('id')]

	if (plan.score) {
		columns.push(plan.score + ' AS ' + schema.scoreAlias)
	}

	for (let name of names) {
		columns.push(schema.column(name))
	}

	let sql = `${plan.pragma ?? ''}SELECT ${columns.join(', ')} ${source} LIMIT ${limit}`

	return { sql, names, parameters: params.values, scored: plan.score !== undefined }
}

export function knn(schema: Schema, request: Common & Exact) {
	options(
		request,
		[...common, 'mmr', 'vector', 'field', 'distance', 'similarity', 'filter'],
		'knn'
	)

	let params = new Parameters()
	let vector = vectorScore(
		schema,
		params,
		request.field,
		request.vector,
		request,
		request.mmr !== undefined
	)
	let conditions = request.filter === undefined ? [] : [filter(schema, params, request.filter)]

	// Cosine similarity in YDB is 1 for a zero norm, including rows written by other clients.
	if (request.distance === 'cosine' || request.similarity === 'cosine') {
		let column = schema.column(request.field)
		let norm = `Knn::InnerProductSimilarity(${column}, ${column})`
		conditions.push(
			schema.vectors.get(request.field)?.vector === Float32Vector
				? `${norm} BETWEEN ${params.add(new Double(minCosineSquaredNorm))} AND ${params.add(new Double(maxCosineSquaredNorm))}`
				: norm + ' > 0'
		)
	}

	return select(schema, params, request, {
		vector,
		score: vector.expression,
		order: vector.expression + ' ' + vector.order,
		conditions,
	})
}

export function ann(schema: Schema, request: Common & Ann & { prefix?: unknown }) {
	options(request, [...common, 'mmr', 'vector', 'index', 'searchTopSize', 'prefix'], 'ann')

	let name = resolve(schema, 'vector', request.index)
	let index = schema.index(name)

	if (index.kind !== 'vector') {
		throw new TypeError('ann requires a vector index')
	}

	let params = new Parameters()
	let conditions = prefix(schema, params, index.prefix ?? [], request.prefix)
	let vector = vectorScore(
		schema,
		params,
		index.field,
		request.vector,
		index,
		request.mmr !== undefined
	)

	// The prefixed k-means rewrite needs the Knn expression itself as the sort key.
	return select(schema, params, request, {
		vector,
		score: vector.expression,
		order: vector.expression + ' ' + vector.order,
		conditions,
		view: index.name ?? name,
		pragma: pragma(request.searchTopSize),
	})
}

export function fulltext(
	schema: Schema,
	request: Common & Text & { prefix?: unknown; filter?: unknown }
) {
	options(request, [...common, 'text', 'index', 'prefix', 'filter'], 'fulltext')

	let name = resolve(schema, 'fulltext', request.index)
	let index = schema.index(name)

	if (index.kind !== 'fulltext') {
		throw new TypeError('fulltext requires a full-text index')
	}

	let params = new Parameters()
	let score = textScore(schema.column(index.field), request.text, params)
	let conditions = prefix(schema, params, index.prefix ?? [], request.prefix)
	conditions.push(score + ' > 0')

	if (request.filter !== undefined) {
		conditions.push(
			filter(schema, params, request.filter, ['id', ...(index.prefix ?? []), index.field])
		)
	}

	return select(schema, params, request, {
		score,
		order: schema.scoreAlias + ' DESC',
		conditions,
		view: index.name ?? name,
	})
}

function compatible(a: Index, b: Index) {
	let left = a.prefix ?? []
	let right = b.prefix ?? []

	return (
		left.length === right.length &&
		left.every((key) => {
			return right.includes(key)
		})
	)
}

function pair(schema: Schema) {
	let found: Branches<string> | undefined

	for (let [text, a] of schema.indexes) {
		if (a.kind !== 'fulltext') {
			continue
		}

		for (let [vector, b] of schema.indexes) {
			if (b.kind === 'vector' && compatible(a, b)) {
				if (found) {
					throw new TypeError(
						'Specify indexes when several hybrid index pairs are compatible'
					)
				}

				found = { text, vector }
			}
		}
	}

	if (!found) {
		throw new TypeError(
			'hybrid requires full-text and vector indexes with the same prefix fields'
		)
	}

	return found
}

function weights(fusion?: Fusion) {
	if (fusion === undefined) {
		return ''
	}

	options(fusion, ['kind', 'weights'], 'fusion')
	if (fusion.kind !== 'rrf') {
		throw new TypeError('Only RRF fusion is supported')
	}

	if (fusion.weights === undefined) {
		return ''
	}

	options(fusion.weights, ['text', 'vector'], 'weights')
	let { text, vector } = fusion.weights

	if (
		!Number.isFinite(text) ||
		!Number.isFinite(vector) ||
		text < 0 ||
		vector < 0 ||
		!(text || vector)
	) {
		throw new RangeError(
			'Expected finite nonnegative weights with at least one positive weight'
		)
	}

	return `, (${text}, ${vector}) AS Weights`
}

export function hybrid(schema: Schema, request: Common & Hybrid) {
	options(
		request,
		[
			...common,
			'text',
			'vector',
			'indexes',
			'candidates',
			'searchTopSize',
			'prefix',
			'candidateFilter',
			'mmr',
			'fusion',
		],
		'hybrid'
	)

	let indexes = request.indexes === undefined ? pair(schema) : request.indexes
	options(indexes, ['text', 'vector'], 'indexes')

	let { text: lexical, vector: vectorName } = indexes
	let text = schema.index(lexical)
	let semantic = schema.index(vectorName)

	if (text.kind !== 'fulltext' || semantic.kind !== 'vector') {
		throw new TypeError('hybrid requires full-text and vector indexes')
	}

	if (!compatible(text, semantic)) {
		throw new TypeError('Both hybrid indexes must have the same prefix fields')
	}

	let keys = text.prefix ?? []
	let params = new Parameters()
	let conditions = prefix(schema, params, keys, request.prefix)

	if (request.candidateFilter !== undefined) {
		conditions.push(
			filter(schema, params, request.candidateFilter, ['id', ...keys, text.field])
		)
	}

	let relevance = textScore(schema.column(text.field), request.text, params)
	let vector = vectorScore(
		schema,
		params,
		semantic.field,
		request.vector,
		semantic,
		request.mmr !== undefined
	)

	let count =
		(request.mmr === undefined
			? positive(request.limit, 'limit', 4096)
			: positive(request.mmr?.fetchK, 'mmr.fetchK', 256)) * 10
	let candidates =
		request.candidates === undefined ? { text: count, vector: count } : request.candidates

	options(candidates, ['text', 'vector'], 'candidates')
	let lexicalCount = positive(candidates.text, 'candidates.text', 65536)
	let vectorCount = positive(candidates.vector, 'candidates.vector', 65536)

	// YQL requires literal tuples. Explicit pools allow LIMIT to be a parameter.
	let order = `HybridRank(${relevance}, ${vector.expression}, "rrf" AS Mode,
  ("${text.name ?? lexical}", "${semantic.name ?? vectorName}") AS Indexes,
  (${lexicalCount}, ${vectorCount}) AS Limits${weights(request.fusion)})`

	return select(schema, params, request, {
		order,
		vector,
		conditions,
		pragma: pragma(request.searchTopSize),
	})
}
