import type { YdbColumn } from './columns.js'

export type YdbVectorIndexOptions = { clusters: number; levels: number } & (
	| { distance: 'cosine' | 'manhattan' | 'euclidean'; similarity?: never }
	| { similarity: 'cosine' | 'inner_product'; distance?: never }
)

type Kind = 'sync' | 'async' | 'unique' | YdbVectorIndexOptions

export function checkIndexName(name: string) {
	if (typeof name !== 'string' || name.length === 0)
		throw new TypeError('Expected a non-empty index name')
}

export class YdbIndex {
	readonly name: string
	readonly kind: Kind
	readonly columns: readonly YdbColumn[]
	readonly covering: readonly YdbColumn[]

	constructor(
		name: string,
		kind: Kind,
		columns: readonly YdbColumn[],
		covering: readonly YdbColumn[] = []
	) {
		checkIndexName(name)
		if (!columns.length) throw new TypeError('An index requires at least one column')
		if (new Set(columns).size !== columns.length || new Set(covering).size !== covering.length)
			throw new Error('Duplicate index column')
		if (typeof kind === 'object' && !columns.at(-1)?.vector)
			throw new Error('A vector index must end with a vector column')
		this.name = name
		this.kind = kind
		this.columns = Object.freeze([...columns])
		this.covering = Object.freeze([...covering])
		Object.freeze(this)
	}

	cover(...fields: [YdbColumn, ...YdbColumn[]]) {
		return new YdbIndex(this.name, this.kind, this.columns, [...this.covering, ...fields])
	}
}

function definition(name: string, kind: Kind) {
	return {
		on(...columns: [YdbColumn, ...YdbColumn[]]) {
			return new YdbIndex(name, kind, columns)
		},
	}
}

export function index(name: string, options: { mode?: 'sync' | 'async' } = {}) {
	let mode = options.mode ?? 'sync'
	if (mode !== 'sync' && mode !== 'async')
		throw new TypeError('Expected sync or async index mode')
	return definition(name, mode)
}

export function uniqueIndex(name: string) {
	return definition(name, 'unique')
}

export function vectorIndex(name: string, config: YdbVectorIndexOptions) {
	let { clusters, levels, distance, similarity } = config
	if (
		!Number.isSafeInteger(clusters) ||
		clusters < 2 ||
		!Number.isSafeInteger(levels) ||
		levels < 1
	)
		throw new RangeError('Expected at least two clusters and one level')
	if (
		distance !== undefined &&
		similarity === undefined &&
		['cosine', 'manhattan', 'euclidean'].includes(distance)
	)
		return definition(name, Object.freeze({ distance, clusters, levels }))
	if (
		similarity !== undefined &&
		distance === undefined &&
		['cosine', 'inner_product'].includes(similarity)
	)
		return definition(name, Object.freeze({ similarity, clusters, levels }))
	throw new TypeError('Choose one supported distance or similarity for the vector index')
}
