import { Text, Uint64 } from '@ydbjs/value/primitive'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'

import { alias, fulltextMatch, fulltextScore, text, uint64, ydbTable } from './core.ts'
import { checkPredicate, compile } from './dialect.ts'

let docs = ydbTable('docs', { id: uint64().primaryKey(), body: text('contents') })

test('repeated scores bind their text once without shifting unrelated parameters', () => {
	let input = "O'Reilly"
	let score = fulltextScore(docs.body, input)
	let query = compile(
		sql`SELECT ${null}, ${input}, ${score} WHERE ${gt(score, 0)} AND ${eq(docs.id, 2n)} LIMIT ${3}`
	)
	expect(query.sql).not.toContain(input)
	expect(query.sql.match(/\$p1\b/gu)).toHaveLength(2)
	expect(query.sql).toContain('> 0')
	expect(query.sql).toContain('LIMIT $p3')
	expect(query.params).toEqual([input, new Text(input), new Uint64(2n), 3])
	expect(compile(score.matches()).params).toEqual([new Text(input)])
})

test('rejects invalid full-text options and unsafe integer primary key predicates', () => {
	let score = fulltextScore(docs.body, 'terms')
	// @ts-expect-error YDB can silently interpret query operators as plain keyword separators.
	expect(() => fulltextMatch(docs.body, '+database -manual', { mode: 'query' })).toThrow(/mode/u)
	expect(() => checkPredicate(and(score.matches(), eq(docs.id, 1n))!, docs)).toThrow(
		/integer primary key/u
	)
	expect(() =>
		checkPredicate(and(fulltextMatch(docs.body, 'terms'), eq(docs.id, 1n))!, docs)
	).toThrow(/integer primary key/u)
	expect(() => fulltextScore(docs.body, ' ')).toThrow(/non-empty/u)
	expect(() => fulltextScore(docs.body, 'q', { k1: Infinity })).toThrow(/k1/u)
	expect(() =>
		fulltextMatch(docs.body, 'q', { defaultOperator: 'or', minimumShouldMatch: '101%' })
	).toThrow(/minimumShouldMatch/u)
	expect(() => compile(gt(score, 1))).toThrow(/matches/u)
})

test('full-text key guards follow the rendered column qualifier', () => {
	let match = fulltextMatch(docs.body, 'database')
	let same = alias(docs, 'docs')
	let other = alias(docs, 'other')
	let copy = ydbTable('docs', { externalId: uint64('id').primaryKey() })
	for (let column of [same.id, copy.externalId]) {
		expect(() => checkPredicate(and(match, inArray(column, [1n, 2n]))!, docs)).toThrow(
			/integer primary key/u
		)
	}
	expect(() => checkPredicate(and(match, eq(other.id, 1n))!, docs)).not.toThrow()
	expect(() =>
		checkPredicate(sql`${match} AND ${sql.param(inArray(docs.id, [1n, 2n]))}`, docs)
	).toThrow(/integer primary key/u)
})
