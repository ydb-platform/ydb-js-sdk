import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, text, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'
declare let db: YdbDatabase
let target = ydbTable('target', { id: int32().primaryKey(), n: int32().notNull() })
let input = ydbTable('input', { id: int32().primaryKey(), n: int32(), label: text().notNull() })
let rows = await db
	.update(target)
	.set({ n: input.id })
	.from(input)
	.where(eq(input.id, target.id))
	.returning()
expectTypeOf(rows).toEqualTypeOf<(typeof target.$inferSelect)[]>()
// @ts-expect-error The source may contain nulls.
db.update(target).set({ n: input.n })
// @ts-expect-error The source type is incompatible.
db.update(target).set({ n: input.label })
// @ts-expect-error An explicit predicate is required before execution.
db.update(target).set({ n: 1 }).from(input).execute()
