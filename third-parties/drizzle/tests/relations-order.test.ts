import { defineRelations, sql } from 'drizzle-orm'
import { expect, inject, onTestFinished, test } from 'vitest'
import { boolean, createTable, primaryKey, text, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

function fixture() {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let authors = ydbTable(
		'authors_' + suffix,
		{
			id: uint64().notNull(),
			tenant: uint64('tenant_id').notNull(),
			name: text('__order0').notNull(),
			enabled: boolean().notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let posts = ydbTable('posts_' + suffix, {
		id: uint64().primaryKey(),
		tenant: uint64('tenant_id').notNull(),
		owner: uint64('author_id'),
		likes: uint64(),
		published: boolean().notNull(),
	})
	let votes = ydbTable('votes_' + suffix, {
		id: uint64().primaryKey(),
		tenant: uint64(),
		by: uint64('user_id'),
		postId: uint64('post_id'),
	})
	let relations = defineRelations({ authors, posts, votes }, (r) => ({
		authors: {
			posts: r.many.posts({ alias: 'all' }),
			visible: r.many.posts({
				from: [r.authors.tenant, r.authors.id],
				to: [r.posts.tenant, r.posts.owner],
				where: { published: true },
			}),
			enabledPosts: r.many.posts({ alias: 'enabled' }),
		},
		posts: {
			author: r.one.authors({
				from: [r.posts.tenant, r.posts.owner],
				to: [r.authors.tenant, r.authors.id],
				alias: 'all',
			}),
			enabledAuthor: r.one.authors({
				from: [r.posts.tenant, r.posts.owner],
				to: [r.authors.tenant, r.authors.id],
				where: { enabled: true },
				alias: 'enabled',
			}),
			voters: r.many.authors({
				from: r.posts.id.through(r.votes.postId),
				to: [r.authors.tenant.through(r.votes.tenant), r.authors.id.through(r.votes.by)],
			}),
		},
	}))
	let db = drizzle(inject('connectionString'), { relations })
	onTestFinished(() => db.close())
	return { db, authors, posts, votes }
}

async function setup(signal: AbortSignal) {
	let { db, authors, posts, votes } = fixture()
	for (let table of [authors, posts, votes]) {
		onTestFinished(async () => {
			await db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 })
		})
	}
	await Promise.all([authors, posts, votes].map((t) => db.execute(createTable(t), { signal })))
	await db
		.insert(authors)
		.values([
			{ tenant: 1n, id: 1n, name: 'Ben', enabled: true },
			{ tenant: 1n, id: 2n, name: 'Ada', enabled: false },
			{ tenant: 1n, id: 3n, name: 'Cara', enabled: true },
			{ tenant: 2n, id: 1n, name: 'Zed', enabled: true },
		])
		.execute({ signal })
	await db
		.insert(posts)
		.values([
			{ id: 10n, tenant: 1n, owner: 1n, likes: 3n, published: true },
			{ id: 11n, tenant: 1n, owner: 1n, likes: 25n, published: false },
			{ id: 12n, tenant: 1n, owner: 1n, likes: null, published: true },
			{ id: 20n, tenant: 1n, owner: 2n, likes: 9n, published: true },
			{ id: 30n, tenant: 2n, owner: 1n, likes: 50n, published: true },
			{ id: 31n, tenant: 2n, owner: 1n, likes: 1n, published: false },
			{ id: 80n, tenant: 1n, owner: null, likes: 100n, published: true },
		])
		.execute({ signal })
	return { db, votes }
}

test('related order keys preserve composite identities, absent relations and filter direction', async ({
	signal,
}) => {
	let { db } = await setup(signal)
	let posts = await db.query.posts
		.findMany({
			columns: { id: true },
			orderBy: { author: { name: 'asc' }, id: 'asc' },
		})
		.execute({ signal })
	expect(posts.map((p) => p.id)).toEqual([80n, 20n, 10n, 11n, 12n, 30n, 31n])
	let columns = { name: true } as const
	let counted = await db.query.authors
		.findMany({
			columns,
			extras: { __order0_: (author) => sql<bigint>`${author.tenant}` },
			orderBy: { posts: 'desc(count)' },
		})
		.execute({ signal })
	expect(counted.map((row) => row.name)).toEqual(['Ben', 'Zed', 'Ada', 'Cara'])
	let first = await db.query.authors
		.findFirst({
			columns,
			orderBy: { posts: { likes: 'desc(avg)' } },
			offset: 1,
		})
		.execute({ signal })
	expect(first).toEqual({ name: 'Ben' })
	let ranked = await db.query.authors
		.findMany({
			columns,
			orderBy: { visible: { likes: 'desc(max)' }, posts: { likes: 'asc(min)' } },
		})
		.execute({ signal })
	expect(ranked.map((r) => r.name)).toEqual(['Zed', 'Ada', 'Ben', 'Cara'])
	let reversed = await db.query.authors
		.findMany({
			columns,
			orderBy: { enabledPosts: 'asc(count)', name: 'asc' },
		})
		.execute({ signal })
	expect(reversed.map((r) => r.name)).toEqual(['Ada', 'Cara', 'Zed', 'Ben'])
	let counts = await db.query.authors
		.findMany({
			columns,
			orderBy: { posts: { likes: 'asc(count)' }, name: 'asc' },
		})
		.execute({ signal })
	expect(counts.map((r) => r.name)).toEqual(['Cara', 'Ada', 'Ben', 'Zed'])
	let byFirst = await db.query.authors
		.findMany({
			columns,
			orderBy: { posts: { tenant: 'asc(first)' }, name: 'asc' },
		})
		.execute({ signal })
	expect(byFirst.map((r) => r.name)).toEqual(['Cara', 'Ada', 'Ben', 'Zed'])
})

test('relation order precedes root and per-parent pagination through a junction', async ({
	signal,
}) => {
	let { db, votes } = await setup(signal)
	await db
		.insert(votes)
		.values([
			{ id: 1n, postId: 11n, tenant: 1n, by: 1n },
			{ id: 2n, postId: 11n, tenant: 2n, by: 1n },
			{ id: 3n, postId: 12n, tenant: 1n, by: 3n },
			{ id: 4n, postId: 31n, tenant: 1n, by: 2n },
		])
		.execute({ signal })
	let page = await db.query.authors
		.findMany({
			columns: { name: true },
			orderBy: { posts: 'desc(count)' },
			limit: 2,
			with: {
				posts: {
					columns: { id: true },
					orderBy: { voters: 'desc(count)', id: 'asc' },
					limit: 1,
				},
			},
		})
		.execute({ signal })
	expect(page).toEqual([
		{ name: 'Ben', posts: [{ id: 11n }] },
		{ name: 'Zed', posts: [{ id: 31n }] },
	])
	let ordered = await db.query.authors
		.findMany({
			columns: { name: true },
			orderBy: { posts: { voters: { name: 'desc(max)' } }, name: 'asc' },
			limit: 2,
			offset: 1,
		})
		.execute({ signal })
	expect(ordered).toEqual([{ name: 'Zed' }, { name: 'Ada' }])

	let report = await db.transaction(
		async (tx) =>
			tx.query.authors.findMany({
				columns: { name: true },
				extras: { __order0_: (author) => sql<bigint>`${author.tenant}` },
				where: { posts: { voters: true } },
				orderBy: { posts: 'desc(count)' },
				limit: 2,
				with: {
					posts: {
						columns: { id: true },
						where: { voters: true },
						orderBy: { voters: 'desc(count)', id: 'asc' },
						limit: 1,
						with: {
							voters: {
								columns: {},
								extras: { label: (user) => sql<string>`${user.name}` },
								orderBy: { posts: 'desc(count)', name: 'asc' },
								limit: 1,
							},
						},
					},
				},
			}),
		{ signal }
	)
	expect(report).toEqual([
		{ name: 'Ben', __order0_: 1n, posts: [{ id: 11n, voters: [{ label: 'Ben' }] }] },
		{ name: 'Zed', __order0_: 2n, posts: [{ id: 31n, voters: [{ label: 'Ada' }] }] },
	])
})

test('invalid relationship ordering fails before execution', () => {
	let { db } = fixture()
	// @ts-expect-error An invalid callback result cannot silently disable ordering.
	expect(() => db.query.posts.findMany({ orderBy: () => true })).toThrow(/orderBy/u)
	// @ts-expect-error A JavaScript caller may omit the aggregate.
	expect(() => db.query.authors.findMany({ orderBy: { posts: { likes: 'desc' } } })).toThrow(
		/aggregate/u
	)
	// @ts-expect-error A column name must refer to the related table.
	expect(() => db.query.posts.findMany({ orderBy: { author: { likes: 'asc' } } })).toThrow(
		/likes/u
	)
	// @ts-expect-error A collection without a column only supports count.
	expect(() => db.query.authors.findMany({ orderBy: { posts: 'desc(max)' } })).toThrow(/count/u)
})
