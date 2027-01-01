import { drizzle } from '@ydbjs/drizzle'
import { text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { asc, defineRelations } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text() })
let posts = ydbTable('posts', { id: uint64().primaryKey(), authorId: uint64(), likes: uint64() })
let relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}))
declare let connectionString: string
let db = drizzle(connectionString, { relations })
let page = db.query.users.findMany({
	columns: { name: true },
	orderBy: { posts: 'desc(count)', id: 'asc' },
	with: { posts: { columns: { id: true }, orderBy: { author: { name: 'asc' } } } },
})
expectTypeOf<Awaited<typeof page>>().toEqualTypeOf<
	{ name: string | null; posts: { id: bigint }[] }[]
>()
db.query.users.findFirst({
	orderBy: { posts: { likes: 'desc(max)', author: { name: 'asc(first)' } } },
})
db.query.posts.findMany({ orderBy: { author: { posts: 'asc(count)' } } })
db.query.users.findMany({ orderBy: (u) => asc(u.name) })
// @ts-expect-error Ordering by a many-side field requires an aggregate.
db.query.users.findMany({ orderBy: { posts: { likes: 'desc' } } })
// @ts-expect-error One-side fields use a plain direction.
db.query.posts.findMany({ orderBy: { author: { id: 'desc(max)' } } })
// @ts-expect-error Only count can target a collection directly.
db.query.users.findMany({ orderBy: { posts: 'desc(avg)' } })
// @ts-expect-error The order path must follow a declared relation.
db.query.users.findMany({ orderBy: { other: 'desc(count)' } })
