import { Text, Uint32, Uint64 } from '@ydbjs/value/primitive'
import { aliasedTable, and, eq, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'

import { primaryKey, text, uint32, uint64, ydbTable } from './core.ts'
import { insert, remove, update } from './mutations.ts'
import type { Session } from './session.ts'

let users = ydbTable('users', {
	id: uint64().primaryKey(),
	name: text('display_name').notNull(),
	group: uint32(),
	note: text(),
})
let row = { id: 1n, name: "Ann's" }
let session = {
	run: async () => {
		throw new Error('Unexpected query execution')
	},
}

test('multi-row UPSERT binds cells by column, skips undefined and preserves null', () => {
	let query = insert(session, users, 'upsert').values([
		{ ...row, group: null, note: undefined },
		{ group: 0, name: 'Bob', id: 2n },
	])
	expect(query.toSQL()).toEqual({
		sql: 'UPSERT INTO `users` (`id`, `display_name`, `group`) VALUES ($p0, $p1, null), ($p2, $p3, $p4)',
		params: [
			new Uint64(1n),
			new Text(row.name),
			new Uint64(2n),
			new Text('Bob'),
			new Uint32(0),
		],
	})
})

test('inconsistent UPSERT rows cannot erase omitted columns', () => {
	let builder = insert(session, users, 'upsert')
	expect(() => builder.values([])).toThrow(/at least one row/u)
	expect(() =>
		builder.values([
			{ ...row, group: 1 },
			{ ...row, note: 'x' },
		])
	).toThrow(/same columns/u)
	expect(() => builder.values([{ ...row, group: 1 }, row])).toThrow(/same columns/u)
	expect(() => builder.values([row, { ...row, group: 1 }])).toThrow(/same columns/u)
})

test('writes reject unknown, missing and null required fields before execution', () => {
	let builder = insert(session, users, 'insert')
	expect(() => builder.values({ ...row, display_name: 'X' })).toThrow(
		/Unknown column "display_name"/u
	)
	expect(() => builder.values({ name: 'X' })).toThrow(/Missing value for column "id"/u)
	expect(() => builder.values({ ...row, name: null })).toThrow(/"name" cannot be null/u)
	expect(() => builder.values(Object.create(row))).toThrow(/Missing value for column "id"/u)
	expect(() =>
		insert(session, users, 'replace').values({ ...row, group: null, note: undefined })
	).toThrow(/Missing value for column "note"/u)
	expect(() => remove(session, aliasedTable(users, 'other'))).toThrow(/alias/u)
})

test('writes reject inherited fields instead of silently omitting them', () => {
	class Patch {
		name = 'Ada'
		get note() {
			return 'also required by the caller'
		}
	}
	expect(() => update(session, users).set(new Patch())).toThrow(/"note" as an own property/u)
})

test('UPDATE omits undefined assignments and preserves SQL expressions', () => {
	let builder = update(session, users)
	expect(() => builder.set({ note: undefined })).toThrow(/No values/u)
	expect(() => builder.set({ id: 3n })).toThrow(/primary key/u)
	let query = builder
		.set({ name: undefined, group: sql`42u`, note: null })
		.where(eq(users.id, 2n))
	expect(query.toSQL()).toEqual({
		sql: 'UPDATE `users` SET `group` = 42u, `note` = null WHERE `users`.`id` = $p0',
		params: [new Uint64(2n)],
	})
})

test('UPDATE and DELETE require an explicit predicate even when dynamic filters are empty', async () => {
	let changes = update(session, users).set({ name: 'X' })
	let deletion = remove(session, users)
	expect(() => deletion.where(and(undefined))).toThrow(/SQL condition/u)
	await expect(Promise.resolve(deletion)).rejects.toThrow(/where/u)
	await expect(Promise.resolve(changes)).rejects.toThrow(/where/u)
})

test('await and execute run one mutation and propagate execution errors', async ({ signal }) => {
	let run = vi.fn<Session['run']>().mockResolvedValueOnce(undefined)
	let deletion = remove({ run }, users).where(eq(users.id, 3n))
	expect(run).not.toHaveBeenCalled()
	await deletion
	expect(run).toHaveBeenCalledTimes(1)
	let cause = new Error('write failed')
	run.mockRejectedValueOnce(cause)
	await expect(deletion.execute({ signal, timeout: 500 })).rejects.toBe(cause)
	expect(run).toHaveBeenCalledTimes(2)
	expect(run.mock.calls[1]?.[1]).toEqual({ signal, timeout: 500 })
})

test('nullable primary key components must be supplied and cannot be updated', () => {
	let members = ydbTable(
		'members',
		{ userId: uint64(), tenantId: uint64().notNull(), name: text() },
		(t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
	)
	expect(() => insert(session, members, 'upsert').values({ tenantId: 1n })).toThrow(
		/Missing value for column "userId"/u
	)
	expect(() =>
		insert(session, members, 'insert').values({ tenantId: 1n, userId: undefined })
	).toThrow(/Missing value for column "userId"/u)
	expect(() => update(session, members).set({ tenantId: 2n })).toThrow(/primary key/u)
	expect(() => update(session, members).set({ userId: null })).toThrow(/primary key/u)
})

test('a projection alias cannot redirect DELETE or UPDATE to another column', () => {
	let collision = eq(users.id.as('group'), 1n)
	expect(() => remove(session, users).where(collision)).toThrow(/SELECT alias/u)
	expect(() => remove(session, users).where(sql`${sql.param(collision)}`)).toThrow(
		/SELECT alias/u
	)
	expect(() =>
		update(session, users)
			.set({ note: sql`${users.name.as('note')}` })
			.where(eq(users.id, 1n))
	).toThrow(/SELECT alias/u)
	expect(() =>
		update(session, users)
			.set({ note: 'ok' })
			.where(and(eq(users.name, 'Ada'), collision))
	).toThrow(/SELECT alias/u)
})
