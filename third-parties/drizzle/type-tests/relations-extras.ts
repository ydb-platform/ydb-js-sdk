import { drizzle } from '@ydbjs/drizzle'
import { text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { defineRelations, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable('users', { id: uint64().primaryKey(), name: text() })
let posts = ydbTable('posts', { id: uint64().primaryKey(), authorId: uint64() })
let relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}))
declare let connectionString: string
let db = drizzle(connectionString, { relations })
export let query = db.query.users.findMany({
	columns: { id: true },
	extras: { label: sql<string | null>`${users.name}`.as('ignored') },
	with: {
		posts: {
			columns: {},
			extras: { textId: (post, { sql: yql }) => yql`${post.id}`.mapWith(String) },
			with: { author: { columns: {}, extras: { twice: (u) => sql<bigint>`${u.id} * 2ul` } } },
		},
	},
})
expectTypeOf<Awaited<typeof query>>().toEqualTypeOf<
	{
		id: bigint
		label: string | null
		posts: { textId: string; author: { twice: bigint } | null }[]
	}[]
>()
let first = db.query.posts.findFirst({ columns: {}, extras: { key: (p) => sql<bigint>`${p.id}` } })
expectTypeOf<Awaited<typeof first>>().toEqualTypeOf<{ key: bigint } | undefined>()
// @ts-expect-error A computed field must return SQL.
db.query.users.findMany({ extras: { invalid: () => 1 } })
// @ts-expect-error The nested callback receives posts.
db.query.users.findMany({ with: { posts: { extras: { label: (p) => sql`${p.name}` } } } })
