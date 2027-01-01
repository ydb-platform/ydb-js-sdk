import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('DISTINCT ignores hidden join keys but distinguishes absent and all-null rows', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let users = ydbTable('distinct_users_' + suffix, { id: int32().primaryKey() })
	let posts = ydbTable('distinct_posts_' + suffix, {
		id: int32().primaryKey(),
		owner: int32(),
		title: text(),
	})
	try {
		await db.execute(createTable(users), { signal })
		await db.execute(createTable(posts), { signal })
		await db
			.insert(users)
			.values([{ id: 1 }, { id: 2 }])
			.execute({ signal })
		await db
			.insert(posts)
			.values([
				{ id: 1, owner: 1, title: null },
				{ id: 2, owner: 1, title: null },
				{ id: 3, owner: 1, title: 'a' },
				{ id: 4, owner: 1, title: 'a' },
			])
			.execute({ signal })
		let rows = await db
			.selectDistinct({ post: { title: posts.title } })
			.from(users)
			.leftJoin(posts, eq(users.id, posts.owner))
			.execute({ signal })
		expect(rows).toHaveLength(3)
		expect(rows).toEqual(
			expect.arrayContaining([
				{ post: null },
				{ post: { title: null } },
				{ post: { title: 'a' } },
			])
		)
		await db.transaction(
			async (tx) => {
				let authors = tx
					.$with('authors')
					.as(tx.selectDistinct({ author: posts.owner }).from(posts))
				let unique = await tx
					.with(authors)
					.selectDistinct()
					.from(authors)
					.orderBy(({ author }) => author)
					.limit(10)
				expect(unique).toEqual([{ author: 1 }])
			},
			{ signal }
		)
	} finally {
		await Promise.all(
			[users, posts].map((t) => db.execute(sql`DROP TABLE IF EXISTS ${t}`, { timeout: 5000 }))
		)
	}
})
