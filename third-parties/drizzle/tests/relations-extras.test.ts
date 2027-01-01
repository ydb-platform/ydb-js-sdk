import { defineRelations, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { createTable, decimal, text, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('relational extras retain decoders and hidden inputs on paginated children', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable('users_' + suffix, {
		id: uint64().primaryKey(),
		name: text('full_name'),
		balance: decimal({ precision: 20, scale: 0, mode: 'bigint' }).default(123n),
	})
	let posts = ydbTable('posts_' + suffix, {
		id: uint64().primaryKey(),
		authorId: uint64('user_id'),
		title: text('post_title'),
	})
	let relations = defineRelations({ users, posts }, (r) => ({
		users: { posts: r.many.posts() },
		posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	await db.execute(createTable(users), { signal })
	try {
		await db.execute(createTable(posts), { signal })
		await db
			.insert(users)
			.values([
				{ id: 1n, name: 'Ada' },
				{ id: 2n, name: null },
			])
			.execute({ signal })
		await db
			.insert(posts)
			.values([
				{ id: 1n, authorId: 1n, title: 'old' },
				{ id: 2n, authorId: 1n, title: 'Ada post' },
				{ id: 3n, authorId: 2n, title: 'ignored' },
				{ id: 4n, authorId: 2n, title: null },
				{ id: 5n, authorId: null, title: 'orphan' },
			])
			.execute({ signal })
		let label = sql`${users.name}`.mapWith((value) => '[' + value + ']').as('different')
		let rows = await db.query.users
			.findMany({
				columns: { id: true },
				extras: { label },
				orderBy: { id: 'asc' },
				with: {
					posts: {
						columns: {},
						orderBy: { id: 'asc' },
						limit: 1,
						offset: 1,
						extras: {
							heading: (p, { sql: yql }) =>
								yql<string | null>`${p.title}`.mapWith((value) =>
									value.toUpperCase()
								),
						},
						with: { author: { columns: {}, extras: { label } } },
					},
				},
			})
			.execute({ signal })
		expect(rows).toEqual([
			{
				id: 1n,
				label: '[Ada]',
				posts: [{ heading: 'ADA POST', author: { label: '[Ada]' } }],
			},
			{ id: 2n, label: null, posts: [{ heading: null, author: { label: null } }] },
		])
		let first = db.query.posts.findFirst({
			where: { id: 5n },
			columns: {},
			extras: { line: (post) => sql<string>`${post.title} || ${'!'}` },
			with: { author: { columns: {}, extras: { label } } },
		})
		expect(await first.execute({ signal })).toEqual({ line: 'orphan!', author: null })
		let flat = db.query.users.findFirst({
			columns: {},
			extras: { label, amount: users.balance.as('id') },
			where: { id: 1n },
		})
		expect(await flat.execute({ signal })).toEqual({ label: '[Ada]', amount: 123n })
	} finally {
		try {
			await db.execute(sql`DROP TABLE IF EXISTS ${posts}`, { timeout: 5000 })
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${users}`, { timeout: 5000 })
		}
	}
})
