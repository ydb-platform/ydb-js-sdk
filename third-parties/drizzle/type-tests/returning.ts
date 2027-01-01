import type { YdbDatabase } from '@ydbjs/drizzle'
import { text, uint64, vector, ydbTable } from '@ydbjs/drizzle/core'
import { eq, sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', {
	id: uint64().primaryKey(),
	name: text('display_name').notNull(),
	embedding: vector({ type: 'float', dimensions: 2 }),
})
let row = { id: 1n, name: 'Ada', embedding: null }
let inserted = db.insert(users).values(row)
expectTypeOf(await inserted).toEqualTypeOf<void>()
expectTypeOf(await inserted.returning()).toEqualTypeOf<(typeof users.$inferSelect)[]>()
let upserted = db
	.upsert(users)
	.values([row])
	.returning({ label: users.name, vector: users.embedding })
expectTypeOf(upserted.execute()).toEqualTypeOf<
	Promise<{ label: string; vector: Float32Array | null }[]>
>()
expectTypeOf(await db.replace(users).values(row).returning({ key: users.id })).toEqualTypeOf<
	{ key: bigint }[]
>()
let matching = eq(users.id, 1n)
let updated = db.update(users).set({ name: 'Lin' }).where(matching)
let deleted = db.delete(users).where(matching)
expectTypeOf(await updated.returning({ name: users.name })).toEqualTypeOf<{ name: string }[]>()
expectTypeOf(await deleted.returning()).toEqualTypeOf<(typeof users.$inferSelect)[]>()

let other = ydbTable('other', { id: uint64().primaryKey() })
// @ts-expect-error Only columns from the write target may be returned.
deleted.returning({ id: other.id })
// @ts-expect-error RETURNING does not accept arbitrary SQL expressions.
inserted.returning({ n: sql<number>`1` })
// @ts-expect-error Select one or more columns or use returning() for all columns.
inserted.returning({})
// @ts-expect-error A returning projection is final.
upserted.returning()
// @ts-expect-error DELETE requires an explicit predicate before returning.
db.delete(users).returning()
