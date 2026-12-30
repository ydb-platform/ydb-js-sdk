import { toJs } from '@ydbjs/value'
import { Uint64 } from '@ydbjs/value/primitive'
import { aliasedTable, desc, eq, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { text, uint64, ydbTable } from './core.ts'
import { select } from './select.ts'
import type { Session } from './session.ts'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text('full_name') })
let posts = ydbTable('posts', {
	id: uint64().primaryKey(),
	author: uint64('user_id').notNull(),
	title: text(),
})
let matches = eq(users.id, posts.author)

test('select binds typed predicates and pagination without changing the source query', () => {
	let all = vi.fn<Session['all']>()
	let base = select({ all }).from(users)
	let query = base.where(eq(users.id, 9n)).orderBy(desc(users.id)).limit(4).offset(1).toSQL()
	expect(query.sql).toContain(
		'WHERE `users`.`id` = $p0 ORDER BY `users`.`id` desc LIMIT $p1 OFFSET $p2'
	)
	expect(query.params).toHaveLength(3)
	expect(
		query.params.map((p) => {
			expect(p).toBeInstanceOf(Uint64)
			return toJs(p as Uint64)
		})
	).toEqual([9n, 4n, 1n])
	expect(base.toSQL().params).toEqual([])
	expect(all).not.toHaveBeenCalled()
})

test('select maps expressions in projection order and passes execution options to the session', async () => {
	let all = vi.fn<Session['all']>().mockResolvedValue([['Ada', 3n, 'Ada!']])
	let signal = AbortSignal.timeout(1000)
	let query = select(
		{ all },
		{
			person: users.name,
			next: sql`${users.id} + 1ul`.mapWith(Number).as('c0'),
			greeting: sql<string>`${users.name} || '!'u`,
		}
	).from(users)
	expect(query.toSQL().sql).toContain('1ul AS `c0`')
	expect(query.toSQL().sql.match(/ AS `c0`/gu)).toHaveLength(1)
	let result = await query.execute({ signal, timeout: 500 })
	expect(result).toEqual([{ person: 'Ada', next: 3, greeting: 'Ada!' }])
	expect(all).toHaveBeenCalledWith(expect.anything(), { signal, timeout: 500 })
})

test('implicit join projections keep both ids and nullify only missing tables', async () => {
	let all = vi.fn<Session['all']>().mockResolvedValue([
		[1n, 'Ada', 10n, 1n, null],
		[2n, 'Lin', null, null, null],
	])
	let query = select({ all }).from(users).leftJoin(posts, matches)
	let aliases = Array.from(query.toSQL().sql.matchAll(/ AS `([^`]+)`/gu), ([, name]) => name)
	expect(new Set(aliases).size).toBe(5)
	expect(await query).toEqual([
		{ users: { id: 1n, name: 'Ada' }, posts: { id: 10n, author: 1n, title: null } },
		{ users: { id: 2n, name: 'Lin' }, posts: null },
	])
})

test('a nullable projection distinguishes a missing row from a matched row containing only nulls', async () => {
	let all = vi.fn<Session['all']>().mockResolvedValue([
		[1n, null, 0n],
		[2n, null, null],
	])
	let query = select({ all }, { id: users.id, post: { title: posts.title } })
		.from(users)
		.leftJoin(posts, matches)
	expect(await query).toEqual([
		{ id: 1n, post: { title: null } },
		{ id: 2n, post: null },
	])
})

test('invalid projections and pagination fail before execution', async () => {
	let all = vi.fn<Session['all']>()
	let base = select({ all }).from(users)
	await expect(base.offset(2).execute()).rejects.toThrow(/LIMIT/u)
	await expect(base.limit(-1).execute()).rejects.toThrow(RangeError)
	await expect(base.limit(2).offset(0.5).execute()).rejects.toThrow(RangeError)
	let scoped = base.where(eq(users.id, 1n))
	expect(() => scoped.limit(1).where(undefined)).toThrow(/Combine/u)
	expect(() => base.innerJoin(users, matches)).toThrow(/Duplicate table/u)
	expect(() => select({ all }, {}).from(users).toSQL()).toThrow(/at least one field/u)
	expect(() => select({ all }, { id: posts.id }).from(users).toSQL()).toThrow(/missing from/u)
	let duplicate = select({ all }, { a: sql`1`.as('n'), b: sql`2`.as('n') }).from(users)
	expect(() => duplicate.toSQL()).toThrow(/Duplicate SELECT alias/u)
	expect(() =>
		select({ all }, { constructor: { id: users.id } })
			.from(users)
			.toSQL()
	).toThrow(/projection key/u)
	expect(all).not.toHaveBeenCalled()
})

test('select rejects unbound table aliases and ambiguous left joins', () => {
	let all = vi.fn<Session['all']>()
	let alias = aliasedTable(posts, 'post_alias')
	expect(() => select({ all }).from(alias)).toThrow(/without an alias/u)
	expect(() => select({ all }).from(users).innerJoin(alias, eq(users.id, alias.author))).toThrow(
		/without an alias/u
	)
	let activity = ydbTable('activity', { userId: uint64(), note: text() })
	let missingMarker = select({ all }, { info: activity })
		.from(users)
		.leftJoin(activity, eq(users.id, activity.userId))
	expect(() => missingMarker.toSQL()).toThrow(/non-nullable column/u)
	expect(all).not.toHaveBeenCalled()
})
