import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, text, union, unionAll, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', { id: int32().primaryKey(), name: text() })
let make = () => db.select({ key: users.id, name: users.name }).from(users)
let both = make()
	.limit(2)
	.unionAll(make().limit(1))
	.orderBy(({ key }) => key)
	.limit(2)
expectTypeOf<Awaited<typeof both>>().toEqualTypeOf<{ key: number; name: string | null }[]>()
let seen = union(make(), make(), make()).as('seen')
db.select().from(seen).where(eq(seen.key, 1))
let cte = db.$with('unique').as(unionAll(make(), make()).union(make()))
let cteQuery = db.with(cte).select().from(cte)
expectTypeOf<Awaited<typeof cteQuery>>().toEqualTypeOf<Awaited<typeof both>>()
// @ts-expect-error Filter branches separately, or filter a derived table.
both.where(eq(users.id, 1))
// @ts-expect-error The same result field cannot switch types across branches.
make().union(db.select({ key: users.name, name: users.name }).from(users))
// @ts-expect-error The result keys must agree.
make().unionAll(db.select().from(users))

let flag = () => db.select({ ok: eq(users.id, 1).as('eligible') }).from(users)
flag().where(({ ok }) => ok)
// @ts-expect-error Predicate callbacks receive the SQL expression directly.
flag().where(({ ok }) => ok.sql)
