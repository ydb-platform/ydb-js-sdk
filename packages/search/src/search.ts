import { type Fragment, fragment, join, unsafe } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import { Double, Uint64, Utf8 } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { filter, prefix } from './filter.js'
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

function resolve(schema: Schema, kind: Index['kind'], request: { index?: string }, bound?: string) {
	if (bound !== undefined) {
		if ('index' in request) {
			throw new TypeError('Omit index when searching through a named index')
		}

		return bound
	}

	let name = request.index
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
	let target = encodeVector(spec, input, diverse || name === 'cosine')

	// The index rewrite needs the same expression in SELECT and ORDER BY.
	let expression = fragment`Knn::${unsafe(fn)}(${schema.column(field)}, $target)`
	let sort = order === 'ASC' ? fragment`${expression} ASC` : fragment`${expression} DESC`

	return { expression, sort, field, target }
}

function searchText(input: string) {
	if (typeof input !== 'string' || !input.trim()) {
		throw new TypeError('Expected non-empty search text')
	}

	return new Utf8(input)
}

function pragma(size?: number) {
	if (size === undefined) {
		return fragment``
	}

	let count = positive(size, 'searchTopSize', 4294967295)

	return fragment`PRAGMA ydb.KMeansTreeSearchTopSize = "${unsafe(String(count))}";`
}

type Plan = {
	predicateFields: Iterable<string>
	score?: Fragment
	order: Fragment
	conditions: Fragment[]
	view?: string
	pragma?: Fragment
	vector?: ReturnType<typeof vectorScore>
	text?: Utf8
}

function select(schema: Schema, request: Common, plan: Plan) {
	let names = schema.projection(request.fields === undefined ? schema.defaults : request.fields)
	let count = positive(request.limit, 'limit', 4096)
	let limit = new Uint64(BigInt(count))
	let view = plan.view ? fragment` VIEW ${quote(plan.view)}` : fragment``
	let where = plan.conditions.length
		? fragment` WHERE ${join(plan.conditions, ' AND ')}`
		: fragment``
	let source = fragment`FROM ${schema.tableId}${view}${where} ORDER BY ${plan.order}`

	let parts: Fragment[] = []
	if (plan.pragma) {
		parts.push(plan.pragma)
	}

	// Bind repeated inputs once, including large vectors shared with the MMR stage.
	if (plan.vector) {
		parts.push(fragment`$target = ${plan.vector.target};`)
	}
	if (plan.text) {
		parts.push(fragment`$query = ${plan.text};`)
	}

	if (request.mmr !== undefined && plan.vector) {
		parts.push(
			diversify(schema, {
				source,
				names,
				field: plan.vector.field,
				score: plan.score,
				limit,
				count,
				mmr: request.mmr,
			})
		)
	} else {
		let columns = [schema.columnList(schema.primaryKey)]
		if (plan.score) {
			columns.push(fragment`${plan.score} AS ${schema.scoreAlias}`)
		}
		for (let name of names) {
			columns.push(fragment`${schema.column(name)}`)
		}

		parts.push(fragment`SELECT ${join(columns, ', ')} ${source} LIMIT ${limit}`)
	}

	return {
		...compileFragment(join(parts, '\n')),
		names,
		scored: plan.score !== undefined,
		vectorField: plan.vector?.field,
		predicateFields: plan.predicateFields,
	}
}

export function knn(schema: Schema, request: Common & Exact) {
	options(
		request,
		[...common, 'mmr', 'vector', 'field', 'distance', 'similarity', 'filter'],
		'knn'
	)

	let vector = vectorScore(
		schema,
		request.field,
		request.vector,
		request,
		request.mmr !== undefined
	)
	let condition = request.filter
	let predicateFields = new Set<string>()
	let conditions: Fragment[] = []

	if (condition !== undefined) {
		conditions.push(filter(schema, condition, { fields: predicateFields }))
	}

	// Cosine similarity in YDB is 1 for a zero norm, including rows written by other clients.
	if (request.distance === 'cosine' || request.similarity === 'cosine') {
		let column = schema.column(request.field)
		let norm = fragment`Knn::InnerProductSimilarity(${column}, ${column})`
		conditions.push(
			schema.vectors.get(request.field)?.vector === Float32Vector
				? fragment`${norm} BETWEEN ${new Double(minCosineSquaredNorm)} AND ${new Double(maxCosineSquaredNorm)}`
				: fragment`${norm} > 0`
		)
	}

	return select(schema, request, {
		predicateFields,
		vector,
		score: vector.expression,
		order: vector.sort,
		conditions,
	})
}

export function ann(schema: Schema, request: Common & Ann & { prefix?: unknown }, bound?: string) {
	options(request, [...common, 'mmr', 'vector', 'index', 'searchTopSize', 'prefix'], 'ann')

	let name = resolve(schema, 'vector', request, bound)
	let index = schema.index(name)

	if (index.kind !== 'vector') {
		throw new TypeError('ann requires a vector index')
	}

	let predicateFields = index.prefix ?? []
	let conditions = prefix(schema, predicateFields, request.prefix)
	let vector = vectorScore(schema, index.field, request.vector, index, request.mmr !== undefined)

	// The prefixed k-means rewrite needs the Knn expression itself as the sort key.
	return select(schema, request, {
		predicateFields,
		vector,
		score: vector.expression,
		order: vector.sort,
		conditions,
		view: index.name ?? name,
		pragma: pragma(request.searchTopSize),
	})
}

function textConditions(
	schema: Schema,
	index: Index,
	prefixValue: unknown,
	mode: 'fulltext' | 'hybrid',
	input: unknown,
	score?: Fragment
) {
	let keys = index.prefix ?? []
	let conditions = prefix(schema, keys, prefixValue)
	let excluded = [...keys, index.field]
	let predicateFields = new Set(excluded)

	if (score) conditions.push(fragment`${score} > 0`)
	if (input !== undefined) {
		conditions.push(filter(schema, input, { excluded, mode, fields: predicateFields }))
	}

	return { conditions, predicateFields }
}

export function fulltext(
	schema: Schema,
	request: Common & Text & { prefix?: unknown; filter?: unknown },
	bound?: string
) {
	options(request, [...common, 'text', 'index', 'prefix', 'filter'], 'fulltext')

	let name = resolve(schema, 'fulltext', request, bound)
	let index = schema.index(name)

	if (index.kind !== 'fulltext') {
		throw new TypeError('fulltext requires a full-text index')
	}

	let score = fragment`FulltextScore(${schema.column(index.field)}, $query)`
	let { conditions, predicateFields } = textConditions(
		schema,
		index,
		request.prefix,
		'fulltext',
		request.filter,
		score
	)

	return select(schema, request, {
		predicateFields,
		score,
		text: searchText(request.text),
		order: fragment`${schema.scoreAlias} DESC`,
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

	let { conditions, predicateFields } = textConditions(
		schema,
		text,
		request.prefix,
		'hybrid',
		request.candidateFilter
	)

	let relevance = fragment`FulltextScore(${schema.column(text.field)}, ${searchText(request.text)})`
	let vector = vectorScore(
		schema,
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
	let settings = unsafe(`"rrf" AS Mode,
  ("${text.name ?? lexical}", "${semantic.name ?? vectorName}") AS Indexes,
  (${lexicalCount}, ${vectorCount}) AS Limits${weights(request.fusion)}`)
	let order = fragment`HybridRank(${relevance}, ${vector.expression}, ${settings})`

	return select(schema, request, {
		predicateFields,
		order,
		vector,
		conditions,
		pragma: pragma(request.searchTopSize),
	})
}
