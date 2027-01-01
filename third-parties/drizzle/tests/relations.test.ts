import { asc, defineRelations, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { boolean, createTable, primaryKey, text, uint64, vector, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB nested relations apply filters, order and pagination within each composite key', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable(
		'users_' + suffix,
		{
			userId: uint64('id').notNull(),
			tenantId: uint64('tenant_id').notNull(),
			name: text('full_name'),
		},
		(t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
	)
	let posts = ydbTable('posts_' + suffix, {
		postId: uint64('id').primaryKey(),
		tenantId: uint64('tenant_id').notNull(),
		authorId: uint64('author_id'),
		title: text(),
		published: boolean().notNull(),
	})
	let relations = defineRelations({ users, posts }, (r) => ({
		users: {
			posts: r.many.posts({ alias: 'author' }),
			published: r.many.posts({
				from: [r.users.tenantId, r.users.userId],
				to: [r.posts.tenantId, r.posts.authorId],
				where: { published: true },
			}),
		},
		posts: {
			author: r.one.users({
				alias: 'author',
				from: [r.posts.tenantId, r.posts.authorId],
				to: [r.users.tenantId, r.users.userId],
			}),
		},
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	await db.execute(createTable(users), { signal })
	try {
		await db.execute(createTable(posts), { signal })
		let userId = 9007199254740993n
		await db
			.upsert(users)
			.values([
				{ tenantId: 1n, userId, name: 'Ada' },
				{ tenantId: 2n, userId, name: 'Lin' },
				{ tenantId: 3n, userId, name: null },
			])
			.execute({ signal })
		await db
			.upsert(posts)
			.values([
				{ postId: 1n, tenantId: 1n, authorId: userId, title: 'old', published: true },
				{ postId: 2n, tenantId: 1n, authorId: userId, title: null, published: true },
				{ postId: 3n, tenantId: 1n, authorId: userId, title: 'latest', published: false },
				{ postId: 4n, tenantId: 2n, authorId: userId, title: 'other', published: false },
				{ postId: 5n, tenantId: 2n, authorId: userId, title: 'newest', published: false },
				{ postId: 6n, tenantId: 3n, authorId: null, title: 'orphan', published: true },
			])
			.execute({ signal })

		let result = await db.query.users
			.findMany({
				where: { tenantId: { in: [1n, 2n, 3n] } },
				columns: { name: true },
				orderBy: () => [asc(users.tenantId)],
				with: {
					posts: {
						columns: { title: true },
						orderBy: { postId: 'desc' },
						limit: 1,
						offset: 1,
						with: { author: { columns: { name: true, userId: true } } },
					},
					published: { columns: { postId: true }, orderBy: { postId: 'desc' } },
				},
			})
			.execute({ signal })
		expect(result).toEqual([
			{
				name: 'Ada',
				posts: [{ title: null, author: { name: 'Ada', userId } }],
				published: [{ postId: 2n }, { postId: 1n }],
			},
			{
				name: 'Lin',
				posts: [{ title: 'other', author: { name: 'Lin', userId } }],
				published: [],
			},
			{ name: null, posts: [], published: [] },
		])
		let orphan = await db.query.posts
			.findFirst({
				where: { authorId: { isNull: true } },
				columns: { title: true },
				with: { author: true },
			})
			.execute({ signal })
		expect(orphan).toEqual({ title: 'orphan', author: null })
		expect(
			await db.query.users.findFirst({ where: { tenantId: 4n } }).execute({ signal })
		).toBeUndefined()

		await db.transaction(
			async (tx) => {
				await tx.upsert(posts).values({
					postId: 7n,
					tenantId: 3n,
					authorId: userId,
					title: 'draft',
					published: false,
				})
				let ownWrites = await tx.query.users.findFirst({
					columns: {},
					where: { tenantId: 3n },
					with: { posts: { columns: { title: true }, where: { published: false } } },
				})
				expect(ownWrites).toEqual({ posts: [{ title: 'draft' }] })
			},
			{ signal }
		)
	} finally {
		try {
			await db.execute(sql`DROP TABLE IF EXISTS ${posts}`, { timeout: 5000 })
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${users}`, { timeout: 5000 })
		}
	}
})

test('YDB relational queries decode packed vectors at every selected level', async ({ signal }) => {
	let nodes = ydbTable('nodes_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		parentId: uint64('parent_id'),
		embedding: vector({ type: 'float', dimensions: 2 }),
	})
	let relations = defineRelations({ nodes }, (r) => ({
		nodes: {
			children: r.many.nodes(),
			parent: r.one.nodes({ from: r.nodes.parentId, to: r.nodes.id, optional: false }),
		},
	}))
	await using db = drizzle({ connectionString: inject('connectionString'), relations })
	await db.execute(createTable(nodes), { signal })
	try {
		let first = new Float32Array([0.25, 1])
		let second = new Float32Array([0.5, 2])
		await db
			.upsert(nodes)
			.values([
				{ id: 1n, parentId: null, embedding: first },
				{ id: 2n, parentId: 1n, embedding: second },
				{ id: 3n, parentId: 1n, embedding: null },
			])
			.execute({ signal })
		let columns = { embedding: true } as const
		let result = await db.query.nodes
			.findFirst({
				where: { RAW: eq(nodes.id, 1n) },
				columns,
				with: {
					children: {
						columns,
						orderBy: () => asc(nodes.id),
						with: { parent: { columns } },
					},
				},
			})
			.execute({ signal })
		expect(result).toEqual({
			embedding: first,
			children: [
				{ embedding: second, parent: { embedding: first } },
				{ embedding: null, parent: { embedding: first } },
			],
		})
		let missing = db.query.nodes.findFirst({ where: { id: 1n }, with: { parent: true } })
		await expect(missing.execute({ signal })).rejects.toThrow(/Missing required YDB relation/u)
		let filtered = await db.query.nodes
			.findFirst({ where: { id: 2n }, columns: {}, with: { parent: { where: { id: 99n } } } })
			.execute({ signal })
		expect(filtered).toEqual({ parent: null })
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${nodes}`, { timeout: 5000 })
	}
})
