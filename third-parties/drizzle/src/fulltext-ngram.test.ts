import { expect, test } from 'vitest'
import { createIndex, fulltextIndex, fulltextMatch, text, uint64, ydbTable } from './core.ts'
import { compile } from './dialect.ts'

test('n-gram settings are validated and snapshotted for index creation', () => {
	let ngram = { minLength: 2, maxLength: 6, edge: true }
	let docs = ydbTable('docs', { id: uint64().primaryKey(), body: text() }, (t) => [
		fulltextIndex('ft', { ngram }).on(t.body),
	])
	ngram.edge = false
	let ddl = compile(createIndex(docs, 'ft')).sql
	expect(ddl).toContain(
		'use_filter_edge_ngram=true, filter_ngram_min_length=2, filter_ngram_max_length=6'
	)
	for (let [minLength, maxLength] of [
		[0, 2],
		[4, 2],
		[1, 21],
		[2.5, 4],
	] as const) {
		expect(() => fulltextIndex('ft', { ngram: { minLength, maxLength } })).toThrow(RangeError)
	}
	// @ts-expect-error YDB disallows combining these analyzer filters.
	expect(() => fulltextIndex('ft', { ngram, stemming: 'russian' })).toThrow(/stemming/u)
})

test('wildcards stay inside one bound query parameter', () => {
	let docs = ydbTable('docs', { body: text() })
	let pattern = '%a_"b%'
	let query = compile(fulltextMatch(docs.body, pattern, { mode: 'wildcard' }))
	expect(query.sql).toContain('"Wildcard" AS Mode')
	expect(query.sql).not.toContain(pattern)
	expect(query.params).toMatchObject([{ value: pattern }])
	expect(compile(fulltextMatch(docs.body, pattern, { mode: 'keywords' })).sql).not.toContain(
		'Wildcard'
	)
})

test('unsupported index options and mixed keyword and wildcard settings fail early', () => {
	let docs = ydbTable('docs', { body: text() })
	let ngram = { minLength: 2, maxLength: 5, prefix: true }
	expect(() => fulltextIndex('ft', { ngram })).toThrow(/Unsupported n-gram option/u)
	let mode = { mode: 'wildcard', defaultOperator: 'or' } as const
	// @ts-expect-error A pattern is a single expression and has no keyword operator.
	expect(() => fulltextMatch(docs.body, 'term%', mode)).toThrow(/keywords/u)
})
