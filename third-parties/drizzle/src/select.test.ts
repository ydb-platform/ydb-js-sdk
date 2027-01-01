import { toJs } from '@ydbjs/value'
import { Uint64 } from '@ydbjs/value/primitive'
import { count, desc, eq, gte, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { alias, text, uint64, ydbTable } from './core.ts'
import { $with, select, withQueries } from './select.ts'
import type { Session } from './session.ts'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text('full_name') })
let posts = ydbTable('posts', {
	id: uint64().primaryKey(),
	author: uint64('user_id').notNull(),
	title: text(),
})
let matches = eq(users.id, posts.author)

test('select binds typed predicates and pagination on the original builder', () => {
	let all = vi.fn<Session['all']>()
	let base = select({ all }).from(users)
	base.where(eq(users.id, 9n))
	base.orderBy(desc(users.id))
	base.limit(4).offset(1)
	let query = base.toSQL()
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
	expect(base.toSQL()).toEqual(query)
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

test('a self-join renders the physical table and addresses its two rows separately', async () => {
	let all = vi.fn<Session['all']>().mockResolvedValue([[1n, 'Ada', null, null]])
	let manager = alias(users, 'manager')
	let query = select({ all }).from(users).leftJoin(manager, eq(users.id, manager.id))
	expect(query.toSQL().sql).toContain(
		'LEFT JOIN `users` `manager` ON `users`.`id` = `manager`.`id`'
	)
	expect(await query).toEqual([{ users: { id: 1n, name: 'Ada' }, manager: null }])
})

test('select rejects ambiguous left joins', () => {
	let all = vi.fn<Session['all']>()
	let activity = ydbTable('activity', { userId: uint64(), note: text() })
	let missingMarker = select({ all }, { info: activity })
		.from(users)
		.leftJoin(activity, eq(users.id, activity.userId))
	expect(() => missingMarker.toSQL()).toThrow(/non-nullable column/u)
	expect(all).not.toHaveBeenCalled()
})

test('inline and named projections preserve SQL decoders and typed parameters', async () => {
	let all = vi.fn<Session['all']>().mockResolvedValue([[3n, 2n]])
	let decode = vi.fn((value: unknown) => Number(value))
	let base = select({ all }, { id: posts.id, n: count().mapWith(decode) })
		.from(posts)
		.where(eq(posts.author, 4n))
		.groupBy(posts.id)
		.having(gte(count(), 2))
	let sub = base.as('stats')
	let inline = select({ all }).from(sub).where(eq(sub.id, 3n))
	let cte = $with('stats').as(base)
	let named = withQueries({ all }, [cte]).select().from(cte).where(eq(cte.id, 3n))
	expect(inline.toSQL().sql).toContain('FROM (SELECT')
	expect(named.toSQL().sql).toContain('FROM $`cte_stats` AS `stats`')
	for (let statement of [inline, named]) {
		let { params } = statement.toSQL()
		expect(params[0]).toBeInstanceOf(Uint64)
		expect(params[1]).toBe(2)
		expect(params[2]).toBeInstanceOf(Uint64)
	}
	expect(await inline).toEqual([{ id: 3n, n: 2 }])
	expect(await named).toEqual([{ id: 3n, n: 2 }])
	expect(decode).toHaveBeenCalledTimes(2)
})

test('named expressions require unique declarations and flat output fields', () => {
	let all = vi.fn<Session['all']>()
	let base = select({ all }).from(users)
	let cte = $with('people').as(base)
	expect(() => select({ all }).from(cte).toSQL()).toThrow(/Missing with/u)
	expect(() => withQueries({ all }, [cte, cte]).select().from(cte).toSQL()).toThrow(
		/Duplicate CTE/u
	)
	expect(() => base.as('')).toThrow(/non-empty/u)
	expect(() => base.leftJoin(posts, matches).as('joined')).toThrow(/individual fields/u)
})

test('named expressions bind by identity in declaration order across subqueries', () => {
	let all = vi.fn<Session['all']>()
	let base = select({ all }).from(users).where(eq(users.id, 9n))
	let people = $with('people').as(base)
	let other = $with('people').as(base.limit(2))
	let subset = $with('subset').as(select({ all }, { name: people.name }).from(people))
	let preview = select({ all }).from(subset).limit(1).as('preview')
	let query = withQueries({ all }, [people, subset]).select().from(preview)
	expect(query.toSQL().sql).toContain('FROM $`cte_people` AS `people`;')
	expect(() => withQueries({ all }, [subset, people]).select().from(subset).toSQL()).toThrow(
		/Missing with/u
	)
	expect(() => withQueries({ all }, [other, subset]).select().from(subset).toSQL()).toThrow(
		/Missing with/u
	)
})

test('WHERE and JOIN predicates reject projection aliases that shadow columns', () => {
	let base = select({ all: vi.fn<Session['all']>() }).from(users)
	expect(() => base.where(eq(users.id.as('full_name'), 1n))).toThrow(/SELECT alias/u)
	expect(() => base.innerJoin(posts, eq(users.id, posts.id.as('user_id')))).toThrow(
		/SELECT alias/u
	)
})

test('dynamic select replaces a clause and subqueries keep their original snapshot', () => {
	let session = { all: vi.fn<Session['all']>() }
	let query = select(session).from(users).where(eq(users.id, 1n)).limit(10)
	let snapshot = query.as('original')
	let dynamic = query.$dynamic()
	expect(dynamic).toBe(query)
	dynamic.where(eq(users.id, 2n)).limit(1)
	expect(query.toSQL().params.map((p) => p.value)).toEqual([2n, 1n])
	expect(
		select(session)
			.from(snapshot)
			.toSQL()
			.params.map((p) => p.value)
	).toEqual([1n, 10n])
	dynamic.where(undefined)
	expect(query.toSQL().sql).not.toContain('WHERE')
	expect(query.toSQL().params.map((p) => p.value)).toEqual([1n])
})

test('unresolved aliases cannot redirect grouping, aggregate predicates or ordering', () => {
	let builder = select({ all: vi.fn<Session['all']>() }, { shadow: posts.author.as('id') })
	expect(() => builder.from(posts).having(eq(posts.author.as('id'), 2n))).toThrow(/SELECT alias/u)
	expect(() => builder.from(posts).groupBy(posts.author.as('id'))).toThrow(/SELECT alias/u)
	expect(() => builder.from(posts).orderBy(desc(posts.id)).toSQL()).toThrow(/shadowed/u)
})

test('filters appended after the SELECT was built cannot redirect a column reference', () => {
	let all = vi.fn<Session['all']>()
	let where = sql`false`
	let request = select({ all }).from(users).where(where)
	where.append(sql` OR ${eq(users.id.as('owner'), 1n)}`)
	expect(() => request.toSQL()).toThrow(/SELECT alias/u)
	expect(all).not.toHaveBeenCalled()
})
