import { type SQL, getColumnTable, sql } from 'drizzle-orm'
import { quote } from './default-literal.js'
import { YdbFulltextScore } from './fulltext.js'
import { checkIndexName } from './indexes.js'
import { type YdbTable, checkTable } from './table.js'
import { YdbKnnScore } from './vector.js'

type Branches<T> = { text: T; vector: T }

export interface YdbHybridRankOptions {
	mode?: 'rrf'
	/** Per-branch candidate counts before fusion, independent of the final LIMIT. */
	candidates: Branches<number>
	weights?: Branches<number>
	indexes?: Branches<string>
	k?: number
}

export class YdbHybridRank {
	readonly table: YdbTable
	readonly query: SQL

	constructor(table: YdbTable, query: SQL) {
		this.table = table
		this.query = query
	}
}

function candidateCount(value: number) {
	if (!Number.isSafeInteger(value) || value < 1 || value > 65536) {
		throw new RangeError('HybridRank requires 1–65536 candidates per branch')
	}
	return value
}

/** Use as the sole orderBy argument on the base table. The fused rank is not a projected score. */
export function hybridRank(
	lexical: YdbFulltextScore,
	semantic: YdbKnnScore,
	options: YdbHybridRankOptions
) {
	if (!(lexical instanceof YdbFulltextScore) || !(semantic instanceof YdbKnnScore))
		throw new TypeError('Expected a fulltextScore and a KNN expression')
	let table = getColumnTable(lexical.textColumn)
	checkTable(table)
	if (semantic.vectorColumn.isAlias || getColumnTable(semantic.vectorColumn) !== table)
		throw new Error('HybridRank expressions must use original columns of the same table')
	if (!options?.candidates) throw new TypeError('HybridRank requires explicit candidate counts')
	for (let key of Object.keys(options)) {
		if (!['mode', 'candidates', 'weights', 'indexes', 'k'].includes(key))
			throw new TypeError(`Unsupported HybridRank option "${key}"`)
	}
	let { mode, candidates, weights, indexes, k } = options
	if (mode !== undefined && mode !== 'rrf') throw new TypeError('Only RRF fusion is supported')
	// YDB accepts a bound LIMIT only with explicit literal candidate counts.
	let settings = [
		'"rrf" AS Mode',
		`(${candidateCount(candidates.text)}, ${candidateCount(candidates.vector)}) AS Limits`,
	]
	if (weights !== undefined) {
		let { text, vector } = weights
		if (
			!Number.isFinite(text) ||
			!Number.isFinite(vector) ||
			text < 0 ||
			vector < 0 ||
			(text === 0 && vector === 0)
		)
			throw new RangeError(
				'Expected nonnegative finite weights with at least one positive weight'
			)
		settings.push(`(${text}, ${vector}) AS Weights`)
	}
	if (indexes !== undefined) {
		let { text, vector } = indexes
		checkIndexName(text)
		checkIndexName(vector)
		if (text === vector) throw new Error('HybridRank requires two different indexes')
		settings.push(`(${quote(text)}, ${quote(vector)}) AS Indexes`)
	}
	if (k !== undefined) {
		if (!Number.isFinite(k) || k <= 0)
			throw new RangeError('Expected a positive finite RRF constant k')
		settings.push(`${k} AS K`)
	}
	return new YdbHybridRank(
		table,
		sql`HybridRank(${lexical}, ${semantic}, ${sql.raw(settings.join(', '))})`
	)
}
