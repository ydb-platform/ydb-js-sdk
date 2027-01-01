import { asc, desc, eq, gte, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, text, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB select preserves result order, join keys and missing rows', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable('users_' + suffix, { id: uint64().primaryKey() })
	let posts = ydbTable('posts_' + suffix, {
		id: uint64().primaryKey(),
		userId: uint64('user_id').notNull(),
		title: text(),
	})
	await db.execute(sql`CREATE TABLE ${users} (id Uint64 NOT NULL, PRIMARY KEY (id))`, { signal })
	try {
		await db.execute(
			sql`CREATE TABLE ${posts} (
			id Uint64 NOT NULL, user_id Uint64 NOT NULL, title Utf8, PRIMARY KEY (id)
		)`,
			{ signal }
		)
		await db.execute(sql`UPSERT INTO ${users} (id) VALUES (1ul), (2ul), (3ul)`, { signal })
		await db.execute(sql`UPSERT INTO ${posts} (id, user_id) VALUES (7ul, 2ul)`, { signal })

		let condition = eq(users.id, posts.userId)
		let joined = await db
			.select({ id: users.id, post: { title: posts.title } })
			.from(users)
			.leftJoin(posts, condition)
			.where(gte(users.id, 1n))
			.orderBy(asc(users.id))
			.limit(2)
			.offset(1)
			.execute({ signal })
		expect(joined).toEqual([
			{ id: 2n, post: { title: null } },
			{ id: 3n, post: null },
		])

		let grouped = await db
			.select({ id: users.id, post: { title: posts.title } })
			.from(users)
			.leftJoin(posts, condition)
			.groupBy(users.id, posts.title)
			.orderBy(asc(users.id))
			.execute({ signal })
		expect(grouped).toEqual([
			{ id: 1n, post: null },
			{ id: 2n, post: { title: null } },
			{ id: 3n, post: null },
		])

		let alias = posts.userId.as('id')
		let renamed = await db
			.select({ author: alias })
			.from(posts)
			.orderBy(asc(alias))
			.execute({ signal })
		expect(renamed).toEqual([{ author: 2n }])

		let next = sql`${posts.id} + 1ul`.mapWith(Number).as('next_id')
		let matched = await db
			.select({ post: posts.id, user: users.id, next })
			.from(users)
			.innerJoin(posts, condition)
			.orderBy(asc(next))
			.execute({ signal })
		expect(matched).toEqual([{ post: 7n, user: 2n, next: 8 }])
	} finally {
		try {
			await db.execute(sql`DROP TABLE IF EXISTS ${posts}`, { timeout: 5000 })
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${users}`, { timeout: 5000 })
		}
	}
})

test('filters and pagination apply even when the caller ignores the builder return value', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let orders = ydbTable('drizzle_scope_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		userId: uint64().notNull(),
	})
	await db.execute(createTable(orders), { signal })
	try {
		await db
			.insert(orders)
			.values([
				{ id: 1n, userId: 2n },
				{ id: 2n, userId: 1n },
				{ id: 3n, userId: 1n },
			])
			.execute({ signal })
		let query = db.select().from(orders)
		query.where(eq(orders.userId, 1n))
		query.orderBy(desc(orders.id))
		query.limit(1)
		expect(await query.execute({ signal })).toEqual([{ id: 3n, userId: 1n }])
		let page = query.$dynamic()
		page.offset(1)
		expect(await page.execute({ signal })).toEqual([{ id: 2n, userId: 1n }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${orders}`, { timeout: 5000 })
	}
})
