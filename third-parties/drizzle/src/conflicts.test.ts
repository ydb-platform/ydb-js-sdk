import { Uint64 } from '@ydbjs/value/primitive'
import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'

import { alias, primaryKey, serial, text, uint64, ydbTable } from './core.ts'
import { insert } from './mutations.ts'
import type { Session } from './session.ts'

let writer = {
	all: vi.fn<Session['all']>(),
	run: vi.fn<Session['run']>(),
	execute: vi.fn<Session['execute']>(),
}
let users = ydbTable(
	'users',
	{
		tenant: uint64('tenant_id').notNull(),
		id: uint64('user_id'),
		name: text('full_name'),
	},
	(t) => [primaryKey({ columns: [t.tenant, t.id] })]
)
let target = [users.tenant, users.id]
let first = { tenant: 4n, id: 2n, name: "Ann's" }

test('a conflict target must specify all and only the original primary key columns', () => {
	let add = insert(writer, users, 'insert').values(first)
	let other = alias(users, 'other')
	for (let invalid of [
		[],
		users.name,
		users.id,
		[users.tenant, users.tenant],
		[users.tenant, other.id],
		[users.tenant, users.id.as('name')],
		[...target, users.name],
	]) {
		expect(() => add.onConflictDoNothing({ target: invalid })).toThrow(/full primary key/u)
	}
	expect(() => add.onConflictDoNothing()).toThrow(/target/u)
	expect(() => add.onConflictDoNothing({ target, where: sql`false` })).toThrow(/target/u)
	expect(writer.run).not.toHaveBeenCalled()
})

test('conflicts reject generated, null and SQL key values before execution', () => {
	let docs = ydbTable('docs', { id: serial().primaryKey() })
	expect(() =>
		insert(writer, docs, 'insert').values({}).onConflictDoNothing({ target: docs.id })
	).toThrow(/explicitly/u)
	let items = ydbTable('items', {
		id: uint64()
			.primaryKey()
			.$defaultFn(() => 3n),
	})
	expect(() =>
		insert(writer, items, 'insert')
			.values([{ id: 1n }, {}])
			.onConflictDoNothing({ target: items.id })
	).toThrow(/explicitly/u)
	for (let id of [null, sql`1ul`]) {
		expect(() =>
			insert(writer, users, 'insert')
				.values([first, { ...first, id }])
				.onConflictDoNothing({ target })
		).toThrow(/non-null literal/u)
	}
})

test('conflict handling reuses collected values, preserves the plain insert and binds a single write', async ({
	signal,
}) => {
	let generate = vi.fn(() => 4n)
	let table = ydbTable('items', {
		id: uint64().primaryKey(),
		value: uint64().$defaultFn(generate),
	})
	let execute = vi.fn<Session['execute']>().mockResolvedValue([{ id: 7n }])
	let base = insert({ ...writer, execute }, table, 'insert').values({ id: 7n })
	let query = base.onConflictDoNothing({ target: table.id }).returning({ key: table.id })
	expect(query.toSQL().sql).toContain('LEFT ONLY JOIN `items`')
	expect(query.toSQL().params).toEqual([new Uint64(7n), new Uint64(4n)])
	expect(base.toSQL().sql).toContain('VALUES')
	expect(await query.execute({ signal })).toEqual([{ key: 7n }])
	expect(execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), { signal })
	expect(generate).toHaveBeenCalledTimes(1)
})
