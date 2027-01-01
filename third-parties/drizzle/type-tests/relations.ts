import { drizzle } from '@ydbjs/drizzle'
import { primaryKey, text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { defineRelations } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable(
	'users',
	{
		tenant: uint64().notNull(),
		id: uint64().notNull(),
		name: text('full_name'),
	},
	(t) => [primaryKey({ columns: [t.tenant, t.id] })]
)
let posts = ydbTable('posts', {
	id: uint64().primaryKey(),
	tenant: uint64().notNull(),
	author: uint64('user_id'),
	title: text().notNull(),
})

export let relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: {
		user: r.one.users({
			from: [r.posts.tenant, r.posts.author],
			to: [r.users.tenant, r.users.id],
		}),
	},
}))

declare let connectionString: string
let db = drizzle(connectionString, { relations })
let all = db.query.users.findMany()
expectTypeOf<Awaited<typeof all>>().toEqualTypeOf<(typeof users.$inferSelect)[]>()

export let page = db.query.users.findMany({
	where: { id: { in: [3n, 5n] } },
	columns: { name: true },
	orderBy: { name: 'asc' },
	with: {
		posts: {
			columns: { title: true },
			orderBy: { id: 'desc' },
			limit: 3,
			with: { user: { columns: { id: true } } },
		},
	},
})
expectTypeOf<Awaited<typeof page>>().toEqualTypeOf<
	{
		name: string | null
		posts: { title: string; user: { id: bigint } | null }[]
	}[]
>()

let db2 = drizzle({ connectionString, relations })
let first = db2.query.posts.findFirst({
	where: { title: 'value' },
	columns: { tenant: false, id: false },
	with: { user: true },
})
expectTypeOf<Awaited<typeof first>>().toEqualTypeOf<
	| {
			author: bigint | null
			title: string
			user: typeof users.$inferSelect | null
	  }
	| undefined
>()

let txQuery = db.transaction(async (tx) => tx.query.users.findFirst({ columns: { id: true } }))
expectTypeOf<Awaited<typeof txQuery>>().toEqualTypeOf<{ id: bigint } | undefined>()

// @ts-expect-error The schema uses bigint keys.
db.query.users.findMany({ where: { id: 1 } })
// @ts-expect-error The relation belongs to posts.
db.query.users.findFirst({ with: { user: true } })
// @ts-expect-error A to-one relation cannot have a limit.
db.query.posts.findMany({ with: { user: { limit: 1 } } })
// @ts-expect-error A nested projection must name columns from the related table.
db.query.users.findMany({ with: { posts: { columns: { name: true } } } })
// @ts-expect-error The Drizzle relational API takes an object filter.
db.query.users.findMany({ where: () => true })
// @ts-expect-error Unbound tables are unavailable.
drizzle(connectionString).query.users.findMany()
// @ts-expect-error Correlated filters on other tables require SQL support absent in YQL.
db.query.users.findMany({ where: { posts: true } })
let flat = drizzle(connectionString, { relations: defineRelations({ users }) })
// @ts-expect-error A schema without declared relations does not accept a 'with' clause.
flat.query.users.findMany({ with: { posts: true } })
