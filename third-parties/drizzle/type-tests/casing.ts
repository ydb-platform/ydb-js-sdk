import type { YdbTable } from '@ydbjs/drizzle/core'
import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, primaryKey, snakeCase, text, ydbTableCreator } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

export let table = ydbTableCreator((name) => 'app_' + name, 'snake_case')
export let users = table('users', {
	userId: int32().primaryKey(),
	displayName: text('DisplayName').notNull(),
})
let memberships = table(
	'memberships',
	{ ownerId: int32().notNull(), teamId: int32().notNull() },
	(t) => [primaryKey({ columns: [t.teamId, t.ownerId] })]
)
let states = snakeCase.table('states', { stateCode: text().notNull() })
expectTypeOf<typeof states.$inferInsert>().toEqualTypeOf<{ stateCode: string }>()
declare let db: YdbDatabase
let rows = db
	.select()
	.from(users)
	.innerJoin(memberships, (fields) => eq(fields.users.userId, fields.memberships.ownerId))
expectTypeOf<Awaited<typeof rows>>().toEqualTypeOf<
	{ users: typeof users.$inferSelect; memberships: typeof memberships.$inferSelect }[]
>()
db.insert(users).values({ userId: 1, displayName: 'Ada' })
// @ts-expect-error Physical casing does not change application keys.
db.update(users).set({ display_name: 'Ada' })
// @ts-expect-error Composite keys cannot be updated.
db.update(memberships).set({ teamId: 2 })
// @ts-expect-error Only Drizzle naming conventions are available.
ydbTableCreator((name) => name, 'kebab-case')

type DeclaredKey = NonNullable<(typeof memberships)[typeof YdbTable.PrimaryKey]>
expectTypeOf<DeclaredKey['_']['order']>().toEqualTypeOf<readonly ['teamId', 'ownerId']>()
