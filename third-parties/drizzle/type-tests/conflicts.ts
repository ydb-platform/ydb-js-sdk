import type { YdbDatabase } from '@ydbjs/drizzle'
import { primaryKey, text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', { tenant: uint64().notNull(), id: uint64(), name: text() }, (t) => [
	primaryKey({ columns: [t.tenant, t.id] }),
])
let docs = ydbTable('docs', { id: uint64().primaryKey() })
let add = db.insert(users).values({ tenant: 1n, id: 3n })
let target = [users.tenant, users.id] as const
let skipped = add.onConflictDoNothing({ target })
expectTypeOf(await skipped).toEqualTypeOf<void>()
expectTypeOf(await skipped.returning()).toEqualTypeOf<(typeof users.$inferSelect)[]>()
expectTypeOf(
	await db
		.insert(docs)
		.values({ id: 4n })
		.onConflictDoNothing({ target: docs.id })
		.returning({ key: docs.id })
).toEqualTypeOf<{ key: bigint }[]>()

// @ts-expect-error YDB needs an explicit target.
add.onConflictDoNothing()
// @ts-expect-error The target must belong to this table.
add.onConflictDoNothing({ target: docs.id })
// @ts-expect-error Only key columns are supported.
add.onConflictDoNothing({ target: users.name })
// @ts-expect-error Partial index predicates are unsupported.
add.onConflictDoNothing({ target, where: sql`TRUE` })
// @ts-expect-error An insert has a single conflict action.
skipped.onConflictDoNothing({ target })
// @ts-expect-error UPSERT already defines conflict behavior.
db.upsert(users).values({ tenant: 1n, id: 2n }).onConflictDoNothing({ target })

let updated = add.onConflictDoUpdate({ target, set: { name: 'new' } })
expectTypeOf(await updated.returning({ id: users.id, name: users.name })).toEqualTypeOf<
	{ id: bigint | null; name: string | null }[]
>()
db.insert(users)
	.values({ tenant: 1n, id: 2n })
	.onConflictDoUpdate({ target, set: { name: null } })
// @ts-expect-error The target must belong to this table.
add.onConflictDoUpdate({ target: docs.id, set: { name: 'updated' } })
// @ts-expect-error Only literal assignments are supported.
add.onConflictDoUpdate({ target, set: { name: sql`excluded.name` } })
// @ts-expect-error Do not change primary key columns.
add.onConflictDoUpdate({ target, set: { id: 99n } })
// @ts-expect-error A patch uses the column's type.
add.onConflictDoUpdate({ target, set: { name: 42 } })
// @ts-expect-error Only unconditional updates are supported.
add.onConflictDoUpdate({ target, set: { name: 'new' }, setWhere: sql`false` })
// @ts-expect-error An insert has a single conflict action.
updated.onConflictDoNothing({ target })
