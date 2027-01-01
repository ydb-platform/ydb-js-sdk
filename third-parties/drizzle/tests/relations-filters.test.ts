import { EmptyFilter, defineRelations, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { boolean, createTable, int32, primaryKey, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('relation filters preserve one parent per composite key before pagination', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable(
		'users_' + suffix,
		{
			tenant: int32('tenant_id').notNull(),
			id: int32().notNull(),
			name: text().notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let posts = ydbTable('posts_' + suffix, {
		id: int32().primaryKey(),
		tenant: int32('tenant_id').notNull(),
		user: int32('user_id'),
		published: boolean(),
	})
	let comments = ydbTable('comments_' + suffix, {
		id: int32().primaryKey(),
		post: int32('post_id'),
		score: int32(),
	})
	let relations = defineRelations({ users, posts, comments }, (r) => ({
		users: {
			posts: r.many.posts({ alias: 'author' }),
			visible: r.many.posts({
				alias: 'visible',
				from: [r.users.tenant, r.users.id],
				to: [r.posts.tenant, r.posts.user],
				where: { published: true },
			}),
		},
		posts: {
			author: r.one.users({
				alias: 'author',
				from: [r.posts.tenant, r.posts.user],
				to: [r.users.tenant, r.users.id],
			}),
			visibleAuthor: r.one.users({ alias: 'visible' }),
			comments: r.many.comments(),
		},
		comments: { postInfo: r.one.posts({ from: r.comments.post, to: r.posts.id }) },
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	let tables = [users, posts, comments]
	try {
		await Promise.all(tables.map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(users)
			.values([
				{ tenant: 1, id: 1, name: 'A' },
				{ tenant: 1, id: 2, name: 'B' },
				{ tenant: 2, id: 1, name: 'C' },
				{ tenant: 3, id: 1, name: 'D' },
			])
			.execute({ signal })
		await db
			.insert(posts)
			.values([
				{ id: 8, tenant: 2, user: 1, published: true },
				{ id: 10, tenant: 1, user: 1, published: true },
				{ id: 11, tenant: 1, user: 1, published: true },
				{ id: 12, tenant: 1, user: 1, published: false },
				{ id: 13, tenant: 1, user: 2, published: null },
				{ id: 14, tenant: 2, user: 1, published: true },
				{ id: 15, tenant: 3, user: null, published: true },
			])
			.execute({ signal })
		await db
			.insert(comments)
			.values([
				{ id: 20, post: 10, score: 1 },
				{ id: 21, post: 10, score: 2 },
				{ id: 22, post: 14, score: 3 },
			])
			.execute({ signal })
		let columns = { name: true } as const
		let orderBy = { name: 'asc' } as const
		let page = await db.query.users
			.findMany({
				columns,
				orderBy,
				where: { visible: true },
				limit: 1,
				offset: 1,
			})
			.execute({ signal })
		expect(page).toEqual([{ name: 'C' }])
		expect(
			await db.query.users
				.findMany({ columns, orderBy, where: { posts: false } })
				.execute({ signal })
		).toEqual([{ name: 'D' }])
		expect(
			await db.query.users
				.findMany({ columns, orderBy, where: { visible: false } })
				.execute({ signal })
		).toEqual([{ name: 'B' }, { name: 'D' }])
		let separate = await db.query.users
			.findMany({
				columns,
				where: { AND: [{ posts: { id: 10 } }, { posts: { id: 11 } }] },
				with: { posts: { columns: { id: true }, orderBy: { id: 'asc' } } },
			})
			.execute({ signal })
		expect(separate).toEqual([{ name: 'A', posts: [{ id: 10 }, { id: 11 }, { id: 12 }] }])
		let filtered = await db.query.users
			.findMany({
				columns,
				orderBy,
				where: {
					OR: [
						{ name: 'D' },
						{
							AND: [
								{ posts: { comments: { score: { gte: 2 } } } },
								{ NOT: { posts: { published: false } } },
							],
						},
					],
				},
				with: {
					posts: {
						columns: { id: true },
						where: { comments: true },
						orderBy: { id: 'asc' },
						limit: 1,
					},
				},
			})
			.execute({ signal })
		expect(filtered).toEqual([
			{ name: 'C', posts: [{ id: 14 }] },
			{ name: 'D', posts: [] },
		])
		let missing = await db.query.posts
			.findMany({
				columns: { id: true },
				orderBy: { id: 'asc' },
				where: { visibleAuthor: false },
			})
			.execute({ signal })
		expect(missing).toEqual([{ id: 12 }, { id: 13 }, { id: 15 }])
		let skipped = await db.query.users
			.findMany({ columns, orderBy, where: { posts: { published: EmptyFilter } } })
			.execute({ signal })
		expect(skipped).toEqual([{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }])
	} finally {
		await Promise.all(
			tables.map((t) => db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 }))
		)
	}
})

test('junction filters follow both sides and ignore duplicate or dangling links', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable(
		'users_' + suffix,
		{
			tenant: int32('tenant_id').notNull(),
			id: int32().notNull(),
			name: text().notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let tags = ydbTable('tags_' + suffix, {
		id: int32().primaryKey(),
		name: text().notNull(),
		enabled: boolean(),
	})
	let links = ydbTable('links_' + suffix, {
		id: int32().primaryKey(),
		tenant: int32(),
		user: int32('user_id'),
		tag: int32('tag_id'),
	})
	let relations = defineRelations({ users, tags, links }, (r) => ({
		users: {
			tags: r.many.tags({
				from: [r.users.tenant.through(r.links.tenant), r.users.id.through(r.links.user)],
				to: r.tags.id.through(r.links.tag),
				where: { enabled: true },
			}),
		},
		tags: { users: r.many.users() },
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	let tables = [users, tags, links]
	try {
		await Promise.all(tables.map((t) => db.execute(createTable(t), { signal })))
		await db
			.insert(users)
			.values([
				{ tenant: 1, id: 1, name: 'A' },
				{ tenant: 2, id: 1, name: 'B' },
				{ tenant: 3, id: 1, name: 'C' },
			])
			.execute({ signal })
		await db
			.insert(tags)
			.values([
				{ id: 10, name: 'on', enabled: true },
				{ id: 11, name: 'off', enabled: false },
			])
			.execute({ signal })
		await db
			.insert(links)
			.values([
				{ id: 1, tenant: 1, user: 1, tag: 10 },
				{ id: 2, tenant: 1, user: 1, tag: 10 },
				{ id: 3, tenant: 2, user: 1, tag: 11 },
				{ id: 4, tenant: 3, user: 1, tag: 99 },
				{ id: 5, tenant: 2, user: null, tag: 10 },
			])
			.execute({ signal })
		let columns = { name: true } as const
		let matched = await db.query.users
			.findMany({ columns, where: { tags: { name: 'on' } } })
			.execute({ signal })
		expect(matched).toEqual([{ name: 'A' }])
		let unmatched = await db.query.users
			.findMany({ columns, orderBy: { name: 'asc' }, where: { tags: false } })
			.execute({ signal })
		expect(unmatched).toEqual([{ name: 'B' }, { name: 'C' }])
		let inverse = await db.query.tags
			.findMany({ columns, where: { users: true } })
			.execute({ signal })
		expect(inverse).toEqual([{ name: 'on' }])
		let nested = await db.query.tags
			.findMany({ columns, where: { users: { tags: { enabled: true } } } })
			.execute({ signal })
		expect(nested).toEqual([{ name: 'on' }])
	} finally {
		await Promise.all(
			tables.map((t) => db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 }))
		)
	}
})
