import type { YdbColumn } from './columns.js'

export type YdbVectorIndexOptions = { clusters: number; levels: number } & (
	| { distance: 'cosine' | 'manhattan' | 'euclidean'; similarity?: never }
	| { similarity: 'cosine' | 'inner_product'; distance?: never }
)

export interface YdbNgramOptions {
	minLength: number
	maxLength: number
	/** Index only the beginning of each token for autocomplete. */
	edge?: boolean
}

export type YdbFulltextIndexOptions = {
	tokenizer?: 'standard'
	lowercase?: boolean
} & ({ mode?: 'relevance'; ranking?: 'bm25' } | { mode: 'plain'; ranking?: never }) &
	(
		| { ngram?: never; stemming?: 'english' | 'russian' }
		| { ngram: YdbNgramOptions; stemming?: never }
	)

type TextIndex = Readonly<{
	mode: 'plain' | 'relevance'
	tokenizer: 'standard'
	lowercase: boolean
	stemming?: 'english' | 'russian' | undefined
	ngram?: Readonly<YdbNgramOptions> | undefined
}>

type Kind = 'sync' | 'async' | 'unique' | YdbVectorIndexOptions | TextIndex

export function checkIndexName(name: string) {
	if (typeof name !== 'string' || name.length === 0)
		throw new TypeError('Expected a non-empty index name')
}

export class YdbIndex<
	Name extends string = string,
	K extends Kind = Kind,
	Columns extends readonly YdbColumn[] = readonly YdbColumn[],
> {
	readonly name: Name
	readonly kind: K
	readonly columns: readonly [...Columns]
	readonly covering: readonly YdbColumn[]

	constructor(name: Name, kind: K, columns: Columns, covering: readonly YdbColumn[] = []) {
		checkIndexName(name)
		if (!columns.length) throw new TypeError('An index requires at least one column')
		if (new Set(columns).size !== columns.length || new Set(covering).size !== covering.length)
			throw new Error('Duplicate index column')
		if (typeof kind === 'object') {
			if ('mode' in kind) {
				if (columns.at(-1)?.getSQLType() !== 'Utf8')
					throw new Error('A full-text index must end with a Utf8 column')
			} else if (!columns.at(-1)?.vector)
				throw new Error('A vector index must end with a vector column')
		}
		this.name = name
		this.kind = kind
		this.columns = Object.freeze([...columns] as const)
		this.covering = Object.freeze([...covering])
		Object.freeze(this)
	}

	cover(...fields: [YdbColumn, ...YdbColumn[]]) {
		return new YdbIndex(this.name, this.kind, this.columns, [...this.covering, ...fields])
	}
}

function definition<Name extends string, K extends Kind>(name: Name, kind: K) {
	return {
		on<C extends [YdbColumn, ...YdbColumn[]]>(...columns: C) {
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

export function vectorIndex<Name extends string>(name: Name, config: YdbVectorIndexOptions) {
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
		return definition<Name, Readonly<YdbVectorIndexOptions>>(
			name,
			Object.freeze({ distance, clusters, levels })
		)
	if (
		similarity !== undefined &&
		distance === undefined &&
		['cosine', 'inner_product'].includes(similarity)
	)
		return definition<Name, Readonly<YdbVectorIndexOptions>>(
			name,
			Object.freeze({ similarity, clusters, levels })
		)
	throw new TypeError('Choose one supported distance or similarity for the vector index')
}

export type YdbTextColumn = YdbColumn & { readonly _: { dataType: 'string' } }

/** The last column holds the text. Earlier columns are equality filters for the index. */
export function fulltextIndex<
	Name extends string,
	Mode extends TextIndex['mode'] = 'relevance',
	Ngram extends YdbNgramOptions | undefined = undefined,
>(name: Name, options: YdbFulltextIndexOptions & { mode?: Mode; ngram?: Ngram } = {}) {
	let {
		mode = 'relevance',
		ranking,
		tokenizer = 'standard',
		lowercase = true,
		stemming,
	} = options
	for (let key of Object.keys(options)) {
		if (!['mode', 'ranking', 'tokenizer', 'lowercase', 'stemming', 'ngram'].includes(key))
			throw new TypeError(`Unsupported full-text index option "${key}"`)
	}
	if (mode !== 'plain' && mode !== 'relevance')
		throw new TypeError('Expected plain or relevance mode')
	if (ranking !== undefined && (ranking !== 'bm25' || mode !== 'relevance'))
		throw new TypeError('BM25 ranking requires a relevance index')
	if (
		tokenizer !== 'standard' ||
		typeof lowercase !== 'boolean' ||
		(stemming !== undefined && stemming !== 'english' && stemming !== 'russian')
	)
		throw new TypeError('Invalid full-text analyzer')
	let ngram
	if (options.ngram !== undefined) {
		for (let key of Object.keys(options.ngram)) {
			if (!['minLength', 'maxLength', 'edge'].includes(key))
				throw new TypeError(`Unsupported n-gram option "${key}"`)
		}
		let { minLength, maxLength, edge = false } = options.ngram
		if (stemming !== undefined || typeof edge !== 'boolean')
			throw new TypeError('N-grams require a boolean edge setting and cannot use stemming')
		if (
			!Number.isInteger(minLength) ||
			!Number.isInteger(maxLength) ||
			minLength < 1 ||
			minLength > maxLength ||
			maxLength > 20
		)
			throw new RangeError('Expected 1 <= minLength <= maxLength <= 20 for n-grams')
		ngram = Object.freeze({ minLength, maxLength, edge })
	}
	let kind = Object.freeze({ mode, tokenizer, lowercase, stemming, ngram }) as TextIndex & {
		readonly mode: Mode
		readonly ngram: Readonly<Ngram>
	}
	return {
		on<C extends [...YdbColumn[], YdbTextColumn]>(...columns: C) {
			return new YdbIndex(name, kind, columns)
		},
	}
}
