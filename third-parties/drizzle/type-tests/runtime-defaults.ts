import { sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'
import type { YdbDatabase } from '@ydbjs/drizzle'
import { int32, serial, text, ydbTable } from '@ydbjs/drizzle/core'

declare let db: YdbDatabase
let rows = ydbTable('rows', {
	id: int32()
		.primaryKey()
		.$defaultFn(() => 1),
	createdBy: text()
		.notNull()
		.$defaultFn(() => 'system'),
	updated: int32()
		.$onUpdate(() => sql`42`)
		.notNull(),
	note: text(),
})
expectTypeOf<typeof rows.$inferInsert>().toEqualTypeOf<{
	id?: number | undefined
	createdBy?: string | undefined
	updated?: number | undefined
	note?: string | null | undefined
}>()
db.insert(rows).values({})
db.update(rows).set({ note: 'changed' })
db.upsert(rows).values({ id: 1, createdBy: 'app', updated: 1 })
// @ts-expect-error Client defaults cannot distinguish an insert from the update side of an upsert.
db.upsert(rows).values({ id: 1, updated: 1 })
// @ts-expect-error A function must return a value of the column's type or SQL.
int32().$defaultFn(() => '1')
let key = text().primaryKey()
// @ts-expect-error A key cannot be changed by an update hook.
key.$onUpdate(() => 'new')
// @ts-expect-error An asynchronous default cannot be bound as a scalar.
text().$defaultFn(async () => 'later')
// @ts-expect-error Sequence generation is owned by YDB.
serial().$defaultFn(() => 1)
