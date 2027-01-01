import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, text, ydbTable } from '@ydbjs/drizzle/core'
import { expectTypeOf } from 'vitest'
declare let db: YdbDatabase
let revisions = ydbTable('revisions', {
	id: int32().primaryKey(),
	rev: int32()
		.notNull()
		.default(0)
		.$onUpdate(() => 1),
})
db.insert(revisions).select(db.select({ id: revisions.id }).from(revisions))
let src = ydbTable('src', { id: int32().primaryKey(), title: text().notNull(), note: text() })
let dst = ydbTable('dst', { id: int32().primaryKey(), label: text().notNull(), note: text() })
let q = db.select({ label: src.title, id: src.id }).from(src)
expectTypeOf(await db.insert(dst).select(q).returning()).toEqualTypeOf<
	(typeof dst.$inferSelect)[]
>()
db.upsert(dst).select((qb) => qb.select({ id: src.id, label: src.title }).from(src))
// @ts-expect-error All declared fields are required for REPLACE.
db.replace(dst).select(q)
// @ts-expect-error The key is required.
db.insert(dst).select(db.select({ label: src.title }).from(src))
// @ts-expect-error The selected note is nullable.
db.insert(dst).select(db.select({ id: src.id, label: src.note }).from(src))
// @ts-expect-error Reject keys missing from the target.
db.insert(dst).select(db.select({ id: src.id, label: src.title, x: src.title }).from(src))
// @ts-expect-error Select a typed YDB query.
db.insert(dst).select('SELECT * FROM src')
let generated = ydbTable('a', { id: int32().primaryKey(), label: text().$defaultFn(() => 'x') })
// @ts-expect-error The function cannot generate values inside the database.
db.insert(generated).select(db.select({ id: src.id }).from(src))

let cte = db.$with('input').as(q)
let written = db
	.with(cte)
	.insert(dst)
	.select((qb) => qb.select().from(cte))
	.returning()
expectTypeOf<Awaited<typeof written>>().toEqualTypeOf<(typeof dst.$inferSelect)[]>()
db.with(cte).upsert(dst).select(db.select().from(cte))
// @ts-expect-error REPLACE still needs every field when a CTE supplies rows.
db.with(cte).replace(dst).select(q)
