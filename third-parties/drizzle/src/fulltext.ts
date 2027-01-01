import { Text } from '@ydbjs/value/primitive'
import { SQL, entityKind, sql } from 'drizzle-orm'
import type { YdbTextColumn } from './indexes.js'

type Terms =
	| { defaultOperator?: 'and'; minimumShouldMatch?: never }
	| { defaultOperator: 'or'; minimumShouldMatch?: number | `${number}%` }

export type YdbFulltextMatchOptions =
	| (Terms & { mode?: 'keywords' })
	| {
			mode: 'wildcard'
			defaultOperator?: never
			minimumShouldMatch?: never
	  }
export type YdbFulltextScoreOptions = Terms & { k1?: number; b?: number }

export class SearchTerm extends Text {
	declare readonly value: string
}

function search(
	field: YdbTextColumn,
	text: string,
	options: YdbFulltextMatchOptions | YdbFulltextScoreOptions,
	score: boolean
) {
	if (field.getSQLType() !== 'Utf8' || field.isAlias)
		throw new TypeError('Expected an original Utf8 column')
	if (typeof text !== 'string' || !text.trim())
		throw new TypeError('Expected a non-empty full-text query')
	let { defaultOperator, minimumShouldMatch } = options
	for (let key of Object.keys(options)) {
		if (key === 'defaultOperator' || key === 'minimumShouldMatch') continue
		if (score ? key !== 'k1' && key !== 'b' : key !== 'mode')
			throw new TypeError(`Unsupported full-text option "${key}"`)
	}
	let args = sql`${field}, ${new SearchTerm(text)}`
	if (defaultOperator !== undefined) {
		if (defaultOperator !== 'and' && defaultOperator !== 'or')
			throw new TypeError("defaultOperator must be 'and' or 'or'")
		args.append(
			defaultOperator === 'or'
				? sql`, "Or" AS DefaultOperator`
				: sql`, "And" AS DefaultOperator`
		)
	}
	if (minimumShouldMatch !== undefined) {
		if (
			defaultOperator !== 'or' ||
			!(typeof minimumShouldMatch === 'number'
				? Number.isSafeInteger(minimumShouldMatch) && minimumShouldMatch > 0
				: typeof minimumShouldMatch === 'string' &&
					/^(?:[1-9]\d?|100)%$/u.test(minimumShouldMatch))
		)
			throw new TypeError(
				"minimumShouldMatch requires defaultOperator 'or' and a positive integer or percentage"
			)
		args.append(sql.raw(`, "${minimumShouldMatch}" AS MinimumShouldMatch`))
	}
	return args
}

/**
 * Use indexView(table, name). A wildcard pattern matches the whole field using
 * % and _. Use keywords mode on an edge n-gram index for word completion.
 */
export function fulltextMatch(
	field: YdbTextColumn,
	text: string,
	options: YdbFulltextMatchOptions = {}
) {
	let args = search(field, text, options, false)
	if (options.mode === 'wildcard') {
		if (options.defaultOperator !== undefined)
			throw new TypeError('defaultOperator requires keywords mode')
		args.append(sql`, "Wildcard" AS Mode`)
	} else if (options.mode !== undefined && options.mode !== 'keywords')
		throw new TypeError('Unsupported full-text match mode')
	return sql<boolean>`FulltextMatch(${args})`
}

export class YdbFulltextScore extends SQL<number> {
	static override readonly [entityKind] = 'YdbFulltextScore'
	readonly textColumn: YdbTextColumn

	constructor(column: YdbTextColumn, args: SQL) {
		super(sql`FulltextScore(${args})`.queryChunks)
		this.textColumn = column
	}

	matches() {
		return sql<boolean>`${this} > 0`
	}

	// YDB recognizes the score predicate only with a literal zero, including in gt(score, 0).
	mapToDriverValue(value: unknown) {
		if (value !== 0) throw new RangeError('Use score.matches() or gt(score, 0) in WHERE')
		return sql`0`
	}
}

/** Select the score, filter with score.matches() and order by desc(score) on the same view. */
export function fulltextScore(
	field: YdbTextColumn,
	text: string,
	options: YdbFulltextScoreOptions = {}
) {
	let args = search(field, text, options, true)
	let { k1, b } = options
	if (k1 !== undefined) {
		if (!Number.isFinite(k1) || k1 <= 0) throw new RangeError('Expected a finite positive k1')
		args.append(sql.raw(`, ${k1} AS K1`))
	}
	if (b !== undefined) {
		if (!Number.isFinite(b) || b < 0 || b > 1)
			throw new RangeError('Expected b between 0 and 1')
		args.append(sql.raw(`, ${b} AS B`))
	}
	return new YdbFulltextScore(field, args)
}
