import type { YdbDatabase, YdbSelect } from '@ydbjs/drizzle'
import { text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { desc, eq, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', { id: uint64().primaryKey(), name: text('full_name') })
let posts = ydbTable('posts', { id: uint64().primaryKey(), owner: uint64(), title: text() })
let matches = eq(users.id, posts.owner)

let all = db.select().from(users).where(eq(users.id, 4n)).orderBy(desc(users.id)).limit(2).offset(1)
expectTypeOf<Awaited<typeof all>>().toEqualTypeOf<(typeof users.$inferSelect)[]>()

let joined = db.select().from(users).leftJoin(posts, matches)
expectTypeOf<Awaited<typeof joined>>().toEqualTypeOf<
	{
		users: typeof users.$inferSelect
		posts: typeof posts.$inferSelect | null
	}[]
>()

let selected = db
	.select({
		user: users,
		id: posts.id,
		post: { title: posts.title },
		n: sql`1ul`.mapWith(Number).as('n'),
	})
	.from(users)
let inner = selected.innerJoin(posts, matches)
expectTypeOf<Awaited<typeof inner>>().toEqualTypeOf<
	{
		user: typeof users.$inferSelect
		id: bigint
		post: { title: string | null }
		n: number
	}[]
>()
let left = selected.leftJoin(posts, matches).execute({ signal: AbortSignal.timeout(1000) })
expectTypeOf<Awaited<typeof left>>().toEqualTypeOf<
	{
		user: typeof users.$inferSelect
		id: bigint | null
		post: { title: string | null } | null
		n: number
	}[]
>()

// @ts-expect-error Raw string expressions must use the SQL template.
db.select({ unsafe: 'current_date' })
// @ts-expect-error Pagination accepts numbers only.
all.limit('2')
// @ts-expect-error The source must be a YDB table.
db.select().from(123)

// @ts-expect-error A static select can set each clause only once.
all.where(eq(users.id, 1n))
// @ts-expect-error Replacing pagination requires dynamic mode.
all.limit(10)
let dynamic = all.$dynamic().limit(2).limit(4).where(eq(users.id, 5n)).where(undefined)
expectTypeOf<Awaited<typeof dynamic>>().toEqualTypeOf<(typeof users.$inferSelect)[]>()

function page<T extends YdbSelect>(query: T) {
	return query.limit(10).offset(5)
}
let paged = page(db.select({ name: users.name }).from(users).$dynamic())
expectTypeOf<Awaited<typeof paged>>().toEqualTypeOf<{ name: string | null }[]>()
expectTypeOf<Awaited<ReturnType<typeof page<typeof dynamic>>>>().toEqualTypeOf<
	(typeof users.$inferSelect)[]
>()
// @ts-expect-error Helpers that can replace clauses require explicit dynamic mode.
page(all)
