import { Uint64 } from '@ydbjs/value/primitive'
import { defineRelations, eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'

import { text, timestamp, uint64, ydbTable } from './core.ts'
import { compile } from './dialect.ts'
import { relationalSQL } from './relations-query.ts'
import { $with, select } from './select.ts'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text('full_name') })
let posts = ydbTable('posts', { id: uint64().primaryKey(), authorId: uint64('author_id') })
let schema = { users, posts }
let relations = defineRelations(schema, (r) => ({
	users: { posts: r.many.posts() },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}))

test('flat queries project only selected columns and bind typed predicates', () => {
	let query = relationalSQL(
		relations,
		relations.users,
		{
			where: { id: 1n },
			columns: { id: false },
		},
		true
	)
	let result = compile(query.sql)
	expect(result.sql).toContain('`full_name` AS `name`')
	expect(result.sql).not.toContain('JOIN')
	expect(result.sql).toContain('LIMIT')
	expect(result.params[0]).toBeInstanceOf(Uint64)
})

test('unsupported relation options never turn into broader reads', () => {
	let read = (config: unknown) => relationalSQL(relations, relations.users, config, false)
	expect(() => read({ where: { RAW: eq(users.id.as('name'), 1n) } })).toThrow(/SELECT alias/u)
	expect(() => read({ where: () => false })).toThrow(/where/u)
	expect(() => read({ where: new Date(0) })).toThrow(/where/u)
	expect(() => read({ where: { posts: { missing: true } } })).toThrow(/missing/u)
	expect(() => read({ where: { posts: undefined } })).toThrow(/EmptyFilter/u)
	expect(() => read({ where: { posts: 0 } })).toThrow(/where/u)
	expect(() => read({ with: { missing: true } })).toThrow(/missing/u)
	expect(() => read({ columns: { missing: true } })).toThrow(/missing/u)
	expect(() => read({ columns: {} })).toThrow(/No fields/u)
	expect(() => read({ with: { posts: { extras: () => ({}) } } })).toThrow(/extras/u)
	expect(() => read({ with: { posts: { limit: -1 } } })).toThrow(RangeError)
	expect(() => read({ with: { posts: { orderBy: { missing: 'asc' } } } })).toThrow(/missing/u)
	expect(() => read({ offset: 1 })).toThrow(/LIMIT/u)
})

test('junction tables and filters on the reverse side are included in relational queries', () => {
	let links = ydbTable('links', { postId: uint64(), userId: uint64() })
	let through = defineRelations({ ...schema, links }, (r) => ({
		users: {
			posts: r.many.posts({
				from: r.users.id.through(r.links.userId),
				to: r.posts.id.through(r.links.postId),
			}),
		},
	}))
	let reverse = defineRelations(schema, (r) => ({
		users: { posts: r.many.posts() },
		posts: {
			author: r.one.users({
				from: r.posts.authorId,
				to: r.users.id,
				where: { name: 'Ada' },
			}),
		},
	}))
	let opts = { with: { posts: true } }
	expect(compile(relationalSQL(through, through.users, opts, false).sql).sql).toContain(
		'INNER JOIN `links`'
	)
	expect(compile(relationalSQL(reverse, reverse.users, opts, false).sql).sql).toContain(
		'`users`.`full_name` = $p0'
	)
})

test('temporal filter values require an explicit operator, including under logical conditions', () => {
	let events = ydbTable('events', { time: timestamp() })
	let tables = defineRelations({ events })
	let time = Temporal.Instant.from('2025-01-02T03:04:05.123456Z')
	let read = (where: unknown) => relationalSQL(tables, tables.events, { where }, false)
	expect(() => read({ time })).toThrow(/eq:/u)
	expect(() => read({ OR: [{ time: { NOT: time } }] })).toThrow(/eq:/u)
	expect(compile(read({ time: { eq: time } }).sql).params).toHaveLength(1)
})

test('extras cannot hide selected fields or relations', () => {
	let read = (config: unknown) => relationalSQL(relations, relations.users, config, false)
	expect(() => read({ extras: { id: sql`1` } })).toThrow(/Duplicate relational field/u)
	expect(() => read({ with: { posts: true }, extras: { posts: sql`1` } })).toThrow(
		/Duplicate relational field/u
	)
	expect(() => read({ extras: { invalid: false } })).toThrow(/extras/u)
	expect(() => read({ columns: {}, extras: { skipped: () => undefined } })).toThrow(/No fields/u)
})

test('relational SQL cannot refer to an unbound CTE through a raw predicate', () => {
	let named = $with('users').as(select({ all: async () => [] }).from(posts))
	let where = { RAW: sql`${users.id} IN (SELECT id FROM ${named})` }
	expect(() => relationalSQL(relations, relations.users, { where }, false)).toThrow(
		/Missing with/u
	)
})
