import type { YdbDatabase } from '@ydbjs/drizzle'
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
