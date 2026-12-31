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
