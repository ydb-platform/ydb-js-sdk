import type { YdbDatabase } from '@ydbjs/drizzle'
import { primaryKey, text, uint32, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { and, eq, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', {
	id: uint64().primaryKey(),
	name: text('display_name').notNull(),
	group: uint32(),
})
let row = { id: 1n, name: 'Ann' }
let batch = [row, { id: 2n, name: 'Bob' }] as const
expectTypeOf(db.insert(users).values(batch).execute()).toEqualTypeOf<Promise<void>>()
expectTypeOf(await db.upsert(users).values({ ...row, group: undefined })).toEqualTypeOf<void>()
db.replace(users).values({ ...row, group: null })
db.update(users)
	.set({ name: sql`"Ann"u`, group: undefined })
	.where(and(eq(users.id, 1n)))
db.delete(users)
	.where(eq(users.id, 1n))
	.execute({ signal: AbortSignal.timeout(1000) })

// @ts-expect-error All rows need the primary key.
db.insert(users).values([row, { name: 'Bob' }])
// @ts-expect-error A Uint64 requires bigint.
db.upsert(users).values({ ...row, id: 1 })
// @ts-expect-error UPSERT can insert a row, so required fields cannot be omitted.
db.upsert(users).values({ id: 1n })
// @ts-expect-error REPLACE must specify nullable fields too.
db.replace(users).values(row)
// @ts-expect-error Use null to clear a nullable field explicitly.
db.replace(users).values({ ...row, group: undefined })
// @ts-expect-error Primary keys cannot be updated.
db.update(users).set({ id: 2n })
// @ts-expect-error A patch variable cannot smuggle a primary key into SET.
db.update(users).set(row)
// @ts-expect-error The schema uses the property name, not the physical column name.
db.update(users).set({ display_name: 'Bob' })
// @ts-expect-error A required field cannot be nulled.
db.update(users).set({ name: null })
// @ts-expect-error DELETE requires an explicit predicate.
db.delete(users).execute()
// @ts-expect-error Awaiting an unfinished UPDATE must not silently succeed.
await db.update(users).set({ name: 'X' })

let members = ydbTable(
	'members',
	{
		userId: uint64('user_id'),
		tenantId: uint64('tenant_id').notNull(),
		managerId: uint64('manager_id'),
	},
	(t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
)

db.upsert(members).values({ tenantId: 1n, userId: null })
db.update(members).set({ managerId: 2n }).where(eq(members.tenantId, 1n))
// @ts-expect-error A nullable key can be null but cannot be omitted.
db.insert(members).values({ tenantId: 1n })
// @ts-expect-error All key parts are required on UPSERT.
db.upsert(members).values({ tenantId: 1n, userId: undefined })
// @ts-expect-error The first key component is immutable.
db.update(members).set({ tenantId: 2n })
// @ts-expect-error The second key component is immutable even when nullable.
db.update(members).set({ userId: null })
