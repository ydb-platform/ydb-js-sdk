import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let items = ydbTable('items', { id: int32().primaryKey() })
export let total = db.$count(items, eq(items.id, 1))
expectTypeOf<Awaited<typeof total>>().toEqualTypeOf<number>()
let projection = db.select({ count: total }).from(items)
expectTypeOf<Awaited<typeof projection>>().toEqualTypeOf<{ count: number }[]>()
expectTypeOf(db.transaction(async (tx) => tx.$count(items))).toEqualTypeOf<Promise<number>>()
// @ts-expect-error Count predicates are SQL expressions.
db.$count(items, 1)
