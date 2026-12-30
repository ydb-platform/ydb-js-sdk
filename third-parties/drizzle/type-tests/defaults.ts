import { boolean, int32, primaryKey, text, ydbTable } from '@ydbjs/drizzle/core'
import type { YdbDatabase } from '@ydbjs/drizzle'
import { sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let members = ydbTable(
	'members',
	{
		tenant: int32().notNull().default(1),
		id: int32().notNull(),
		active: boolean().default(false).notNull(),
		nick: text().default('guest'),
	},
	(t) => [primaryKey({ columns: [t.tenant, t.id] })]
)
expectTypeOf<typeof members.$inferInsert>().toEqualTypeOf<{
	tenant?: number | undefined
	id: number
	active?: boolean | undefined
	nick?: string | null | undefined
}>()
db.insert(members).values({ id: 7 })
db.upsert(members).values({ tenant: 1, id: 7, nick: null })
expectTypeOf(await db.insert(members).values({ id: 8 }).returning()).toEqualTypeOf<
	{ tenant: number; id: number; active: boolean; nick: string | null }[]
>()
// @ts-expect-error Defaults apply only when the column is omitted.
db.insert(members).values({ id: 7, active: null })
// @ts-expect-error A partial upsert cannot pick a primary key for an existing row.
db.upsert(members).values({ id: 7 })
// @ts-expect-error REPLACE still requires every declared column.
db.replace(members).values({ tenant: 1, id: 7 })
// @ts-expect-error The value must match the column type.
int32().default('0')
// @ts-expect-error A SQL expression is not a literal default.
text().default(sql`"value"u`)
