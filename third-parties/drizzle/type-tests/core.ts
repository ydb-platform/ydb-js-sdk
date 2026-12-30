import {
	boolean,
	double,
	int32,
	int64,
	text,
	timestamp,
	uint32,
	uint64,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { defineRelations, eq, getTableColumns } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable('users', {
	id: uint64().primaryKey(),
	name: text('display_name').notNull(),
	groupId: uint32(),
})
let events = ydbTable('events', {
	userId: uint64().notNull(),
	count: int32(),
	offset: int64(),
	active: boolean(),
	amount: double(),
	time: timestamp(),
})

expectTypeOf<typeof users.$inferSelect>().toEqualTypeOf<{
	id: bigint
	name: string
	groupId: number | null
}>()
expectTypeOf<typeof users.$inferInsert>().toEqualTypeOf<{
	id: bigint
	name: string
	groupId?: number | null | undefined
}>()
expectTypeOf<typeof events.$inferSelect>().toEqualTypeOf<{
	userId: bigint
	count: number | null
	offset: bigint | null
	active: boolean | null
	amount: number | null
	time: Temporal.Instant | null
}>()
expectTypeOf(getTableColumns(users).id).toEqualTypeOf(users.id)

defineRelations({ users, events }, (r) => ({
	users: { events: r.many.events() },
	events: { owner: r.one.users({ from: r.events.userId, to: r.users.id }) },
}))

eq(users.id, 1n)
// @ts-expect-error Uint64 values require bigint.
eq(users.id, 1)
// @ts-expect-error Physical names are not TS keys.
eq(users.display_name, 'Ada')
