import type { YdbDatabase } from '@ydbjs/drizzle'
import { alias, int32, text, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let a = ydbTable('a', { id: int32().primaryKey(), name: text() })
let b = alias(a, 'b')
let c = alias(a, 'c')
type Row = typeof a.$inferSelect
let right = db
	.select()
	.from(a)
	.innerJoin(b, eq(a.id, b.id))
	.rightJoin(c, (fields) => eq(fields.b.id, fields.c.id))
expectTypeOf<Awaited<typeof right>>().toEqualTypeOf<{ a: Row | null; b: Row | null; c: Row }[]>()
let full = db
	.select({ key: a.id, other: b.id, profile: { name: b.name } })
	.from(a)
	.fullJoin(b, eq(a.id, b.id))
expectTypeOf<Awaited<typeof full>>().toEqualTypeOf<
	{ key: number | null; other: number | null; profile: { name: string | null } | null }[]
>()
let cross = db.select().from(a).crossJoin(b)
expectTypeOf<Awaited<typeof cross>>().toEqualTypeOf<{ a: Row; b: Row }[]>()
// @ts-expect-error CROSS JOIN has no ON condition.
db.select().from(a).crossJoin(b, eq(a.id, b.id))
// @ts-expect-error RIGHT JOIN needs an explicit condition.
db.select().from(a).rightJoin(b)
