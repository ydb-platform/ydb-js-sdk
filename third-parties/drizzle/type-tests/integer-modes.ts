import type { YdbDatabase } from '@ydbjs/drizzle'
import { alias, bigserial, int64, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { defineRelations, eq, inArray, max } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable('users', {
	id: bigserial('user_id', { mode: 'number' }).primaryKey(),
	key: uint64({ mode: 'string' }).notNull(),
	balance: int64('points', { mode: 'number' }).default(0).notNull(),
	amount: int64({ mode: 'string' }),
	native: uint64({ mode: 'bigint' }),
})
let relations = defineRelations({ users })
declare let db: YdbDatabase<typeof relations>
type Row = {
	id: number
	key: string
	balance: number
	amount: string | null
	native: bigint | null
}
expectTypeOf<typeof users.$inferSelect>().toEqualTypeOf<Row>()
expectTypeOf(await db.insert(users).values({ key: '1' }).returning()).toEqualTypeOf<Row[]>()
expectTypeOf(
	await db.query.users.findFirst({ where: { key: '1', id: { in: [1, 2] } } })
).toEqualTypeOf<Row | undefined>()
let source = alias(users, 'source')
let sub = db
	.select({ key: max(source.key).as('max_key') })
	.from(source)
	.as('sub')
expectTypeOf(await db.select().from(sub).where(eq(sub.key, '1'))).toEqualTypeOf<
	{ key: string | null }[]
>()
db.update(users)
	.set({ balance: 42, amount: '-1' })
	.where(inArray(users.id, [1, 2]))
db.upsert(users).values({ id: 2, key: '1' })
// @ts-expect-error Even non-null BigSerial columns are generated only on INSERT.
db.upsert(users).values({ key: '10' })
// @ts-expect-error A number-mode predicate requires a number.
eq(users.id, 1n)
// @ts-expect-error String IDs must be supplied as exact decimal strings.
db.insert(users).values({ key: 1n })
// @ts-expect-error A serial already has a server default.
bigserial({ mode: 'string' }).default('0')
// @ts-expect-error A typed default must have the chosen representation.
uint64({ mode: 'number' }).default(1n)
// @ts-expect-error Only the three supported modes are allowed.
int64({ mode: 'float' })
