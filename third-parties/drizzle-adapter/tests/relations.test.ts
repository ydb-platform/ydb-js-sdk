import { query as createQuery } from '@ydbjs/query'
import { randomUUID } from 'node:crypto'
import { Driver } from '@ydbjs/core'
import { eq as equals, relations } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { YdbDriver, drizzle } from '../src/index.ts'
import { integer, text, ydbTable } from '../src/schema.ts'
import { createLiveContext } from './helpers/context.ts'
import { posts, postsTableName, users, usersTableName } from './helpers/schema.ts'

let live = createLiveContext()

test('runs schema queries against live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert one user, resolve it through schema-aware query API, then delete it again'
	)
	let id = live.baseIntId + 201

	live.liveQueryLog.length = 0
	live.log('schema', id)
	await live.deleteUserRows([id])

	try {
		await live.db.insert(users).values({ id, name: 'twilight sparkle' })

		let inserted = await (live.db as any).query.users.findFirst({
			where: (
				fields: typeof users,
				{ eq }: { eq: (left: unknown, right: unknown) => unknown }
			) => eq(fields.id, id),
		})

		expect(inserted).toEqual({ id, name: 'twilight sparkle' })
		expect(Object.getPrototypeOf(inserted)).toBe(null)
		expect((live.db as any)._.schema?.users).toBeTruthy()
		expect(
			live.liveQueryLog.some(({ query }) =>
				query.includes(`insert into \`${usersTableName}\``)
			)
		).toBe(true)
		expect(
			live.liveQueryLog.some(({ query }) => query.includes(`from \`${usersTableName}\``))
		).toBe(true)
	} finally {
		await live.deleteUserRows([id])
	}
})

test('decodes relational SQL extras once and preserves SQL NULL', async (tc) => {
	if (!live.requireLiveYdb(tc)) return
	using driver = new Driver(inject('connectionString'))
	let adapter = new YdbDriver(driver)
	await using client = adapter.client
	void client
	let db = drizzle(adapter, { schema: { users } })
	let id = live.baseIntId + 223
	let seen: unknown[] = []
	let decode = (value: unknown) => {
		seen.push(value)
		return Number(value)
	}

	try {
		await db.transaction(async () => db.insert(users).values({ id, name: '07' }), {
			signal: tc.signal,
		})
		let rows = await db.transaction(
			async () =>
				db.query.users.findMany({
					columns: { id: true },
					where: (fields, { eq }) => eq(fields.id, id),
					extras: (fields, { sql }) => ({
						code: sql`${fields.name}`.mapWith(decode).as('normalized'),
						empty: sql`CAST(NULL AS Utf8)`.mapWith(decode).as('missing'),
						label: sql`${fields.name}`.as('label'),
					}),
				}),
			{ signal: tc.signal }
		)
		expect(rows).toEqual([{ id, code: 7, empty: null, label: '07' }])
		expect(seen).toEqual(['07'])
		expect(Object.getPrototypeOf(rows[0])).toBe(null)
	} finally {
		await db.transaction(async () => db.delete(users).where(equals(users.id, id)), {
			signal: AbortSignal.timeout(5000),
		})
	}
})

test('returns hydrated rows from findMany on live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert two users, read them through schema-aware findMany with order/limit, then clean both rows'
	)
	let firstId = live.baseIntId + 221
	let secondId = live.baseIntId + 222

	live.log('many', firstId, secondId)
	await live.deleteUserRows([firstId, secondId])

	try {
		await live.db.insert(users).values([
			{ id: firstId, name: 'apple bloom' },
			{ id: secondId, name: 'sweetie belle' },
		])

		let rows = await (live.db as any).query.users.findMany({
			columns: { id: true, name: true },
			where: (
				fields: typeof users,
				{ inArray }: { inArray: (left: unknown, right: unknown[]) => unknown }
			) => inArray(fields.id, [firstId, secondId]),
			orderBy: (fields: typeof users, { desc }: { desc: (value: unknown) => unknown }) =>
				desc(fields.id),
			limit: 2,
		})

		expect(rows).toEqual([
			{ id: secondId, name: 'sweetie belle' },
			{ id: firstId, name: 'apple bloom' },
		])
		for (let row of rows) expect(Object.getPrototypeOf(row)).toBe(null)
	} finally {
		await live.deleteUserRows([firstId, secondId])
	}
})

test('hydrates many relations on live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert one user and two posts, resolve users.posts through schema-aware query API, then clean rows'
	)
	let userId = live.baseIntId + 241
	let firstPostId = live.baseIntId + 242
	let secondPostId = live.baseIntId + 243

	live.liveQueryLog.length = 0
	live.log('users.posts', userId, firstPostId, secondPostId)
	await live.deletePostRows([firstPostId, secondPostId])
	await live.deleteUserRows([userId])

	try {
		await live.db.insert(users).values({ id: userId, name: 'pinkie pie' })
		await live.db.insert(posts).values([
			{ id: firstPostId, userId, title: 'cupcakes' },
			{ id: secondPostId, userId, title: 'party cannon' },
		])

		let row = await (live.db as any).query.users.findFirst({
			columns: { id: true, name: true },
			where: (
				fields: typeof users,
				{ eq }: { eq: (left: unknown, right: unknown) => unknown }
			) => eq(fields.id, userId),
			with: {
				posts: {
					columns: { id: true, title: true },
					orderBy: (
						fields: typeof posts,
						{ asc }: { asc: (value: unknown) => unknown }
					) => asc(fields.id),
				},
			},
		})

		expect(row).toEqual({
			id: userId,
			name: 'pinkie pie',
			posts: [
				{ id: firstPostId, title: 'cupcakes' },
				{ id: secondPostId, title: 'party cannon' },
			],
		})
		expect(Object.getPrototypeOf(row)).toBe(null)
		for (let post of row.posts) expect(Object.getPrototypeOf(post)).toBe(null)
		expect(
			live.liveQueryLog.some(({ query }) => query.includes(`from \`${usersTableName}\``))
		).toBe(true)
		expect(
			live.liveQueryLog.some(({ query }) => query.includes(`from \`${postsTableName}\``))
		).toBe(true)
	} finally {
		await live.deletePostRows([firstPostId, secondPostId])
		await live.deleteUserRows([userId])
	}
})

test('hydrates one relations on live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert one user and one post, resolve posts.author through schema-aware query API, then clean rows'
	)
	let userId = live.baseIntId + 261
	let postId = live.baseIntId + 262

	live.liveQueryLog.length = 0
	live.log('posts.author', userId, postId)
	await live.deletePostRows([postId])
	await live.deleteUserRows([userId])

	try {
		await live.db.insert(users).values({ id: userId, name: 'fluttershy' })
		await live.db.insert(posts).values({ id: postId, userId, title: 'tea time' })

		let row = await (live.db as any).query.posts.findFirst({
			columns: { id: true, title: true },
			where: (
				fields: typeof posts,
				{ eq }: { eq: (left: unknown, right: unknown) => unknown }
			) => eq(fields.id, postId),
			with: {
				author: {
					columns: { id: true, name: true },
				},
			},
		})

		expect(row).toEqual({
			id: postId,
			title: 'tea time',
			author: {
				id: userId,
				name: 'fluttershy',
			},
		})
		expect(Object.getPrototypeOf(row)).toBe(null)
		expect(Object.getPrototypeOf(row.author)).toBe(null)
		expect(
			live.liveQueryLog.some(({ query }) => query.includes(`from \`${postsTableName}\``))
		).toBe(true)
		expect(
			live.liveQueryLog.some(({ query }) => query.includes(`from \`${usersTableName}\``))
		).toBe(true)
	} finally {
		await live.deletePostRows([postId])
		await live.deleteUserRows([userId])
	}
})

test('keeps both sides of a composite relation distinct when a key contains separators', async (tc) => {
	using driver = new Driver(inject('connectionString'))
	let adapter = new YdbDriver(driver)
	await using client = adapter.client
	void client
	await using sql = createQuery(driver)
	let name = 'relation_keys_' + randomUUID().replaceAll('-', '')
	let nodes = ydbTable(name, {
		id: integer().notNull(),
		area: text().notNull(),
		code: text().notNull(),
		parentArea: text('parent_area'),
		parentCode: text('parent_code'),
	})
	let nodeRelations = relations(nodes, ({ one, many }) => ({
		parent: one(nodes, {
			fields: [nodes.parentArea, nodes.parentCode],
			references: [nodes.area, nodes.code],
			relationName: 'tree',
		}),
		children: many(nodes, { relationName: 'tree' }),
	}))
	let db = drizzle(adapter, { schema: { nodes, nodeRelations } })
	let path = sql.identifier(name)
	try {
		await sql`CREATE TABLE ${path} (
			id Int32 NOT NULL, area Utf8 NOT NULL, code Utf8 NOT NULL,
			parent_area Utf8, parent_code Utf8, PRIMARY KEY (area, code)
		)`.signal(tc.signal)
		await sql`UPSERT INTO ${path} (id, area, code, parent_area, parent_code) VALUES
			(1, 'east', 'north|string:west', NULL, NULL),
			(2, 'east|string:north', 'west', NULL, NULL),
			(3, 'leaf', 'a', 'east', 'north|string:west'),
			(4, 'leaf', 'b', 'east|string:north', 'west')`.signal(tc.signal)
		let rows = await db.transaction(
			async () =>
				db.query.nodes.findMany({
					columns: { id: true },
					orderBy: (fields, { asc }) => asc(fields.id),
					with: {
						parent: { columns: { id: true } },
						children: { columns: { id: true } },
					},
				}),
			{ signal: tc.signal }
		)
		expect(rows).toEqual([
			{ id: 1, parent: null, children: [{ id: 3 }] },
			{ id: 2, parent: null, children: [{ id: 4 }] },
			{ id: 3, parent: { id: 1 }, children: [] },
			{ id: 4, parent: { id: 2 }, children: [] },
		])
	} finally {
		await sql`DROP TABLE IF EXISTS ${path}`.signal(AbortSignal.timeout(5000))
	}
})
