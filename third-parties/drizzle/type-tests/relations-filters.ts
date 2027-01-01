import { drizzle } from '@ydbjs/drizzle'
import { text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { defineRelations } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text() })
let posts = ydbTable('posts', { id: uint64().primaryKey(), authorId: uint64(), title: text() })
let relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}))
declare let connectionString: string
let db = drizzle(connectionString, { relations })
let page = db.query.users.findMany({
	where: {
		OR: [
			{ posts: false },
			{ AND: [{ posts: { author: { id: 4n } } }, { NOT: { posts: { title: 'draft' } } }] },
		],
	},
	columns: { name: true },
	with: { posts: { columns: { id: true }, where: { author: true } } },
})
expectTypeOf<Awaited<typeof page>>().toEqualTypeOf<
	{ name: string | null; posts: { id: bigint }[] }[]
>()
let first = db.query.posts.findFirst({ where: { author: { posts: true } } })
expectTypeOf<Awaited<typeof first>>().toEqualTypeOf<typeof posts.$inferSelect | undefined>()
// @ts-expect-error The predicate must reference a field of the target table.
db.query.users.findMany({ where: { posts: { name: 'A' } } })
// @ts-expect-error Nested filters preserve column data types.
db.query.posts.findFirst({ where: { author: { id: 4 } } })
// @ts-expect-error A relation filter requires a boolean or a nested filter.
db.query.users.findMany({ where: { posts: 'yes' } })
