import { drizzle } from '@ydbjs/drizzle'
import { primaryKey, text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { defineRelations } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let users = ydbTable(
	'users',
	{
		tenant: uint64().notNull(),
		id: uint64().notNull(),
		name: text().notNull(),
	},
	(t) => [primaryKey({ columns: [t.tenant, t.id] })]
)
let groups = ydbTable('groups', { id: uint64().primaryKey(), label: text() })
let memberships = ydbTable(
	'memberships',
	{
		tenantId: uint64().notNull(),
		personId: uint64().notNull(),
		groupId: uint64().notNull(),
	},
	(t) => [primaryKey({ columns: [t.tenantId, t.personId, t.groupId] })]
)

let relations = defineRelations({ users, groups, memberships }, (r) => ({
	users: {
		groups: r.many.groups({
			from: [
				r.users.tenant.through(r.memberships.tenantId),
				r.users.id.through(r.memberships.personId),
			],
			to: r.groups.id.through(r.memberships.groupId),
		}),
	},
	groups: { users: r.many.users() },
}))

declare let connectionString: string
let db = drizzle(connectionString, { relations })
let query = db.query.users.findMany({
	columns: { name: true },
	with: {
		groups: {
			columns: { label: true },
			orderBy: { id: 'desc' },
			limit: 1,
			offset: 2,
			with: { users: { columns: { id: true }, where: { tenant: 4n } } },
		},
	},
})
expectTypeOf<Awaited<typeof query>>().toEqualTypeOf<
	{
		name: string
		groups: { label: string | null; users: { id: bigint }[] }[]
	}[]
>()
let reverse = db.query.groups.findFirst({ columns: {}, with: { users: true } })
expectTypeOf<Awaited<typeof reverse>>().toEqualTypeOf<
	{ users: (typeof users.$inferSelect)[] } | undefined
>()

// @ts-expect-error The joined projection exposes group fields, not junction columns.
db.query.users.findMany({ with: { groups: { columns: { personId: true } } } })
// @ts-expect-error Reverse filters use the user table's bigint keys.
db.query.groups.findMany({ with: { users: { where: { id: 8 } } } })
