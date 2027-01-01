import { Text, Uint32, Uint64 } from '@ydbjs/value/primitive'
import { aliasedTable, and, eq, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'

import { primaryKey, text, uint32, uint64, ydbTable } from './core.ts'
import { insert, remove, update } from './mutations.ts'
import { select } from './select.ts'
import type { Session } from './session.ts'

let users = ydbTable('users', {
	id: uint64().primaryKey(),
	name: text('display_name').notNull(),
	group: uint32(),
	note: text(),
})
let row = { id: 1n, name: "Ann's" }
let session = {
	all: vi.fn<Session['all']>(),
	execute: async () => {
		throw new Error('Unexpected query execution')
	},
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

test('rendering rechecks mutable predicates and assignments without freezing valid SQL', () => {
	let condition = sql`false`
	let request = remove(session, users).where(sql`(${condition})`)
	condition.append(sql` OR ${eq(users.id, 1n)}`)
	expect(request.toSQL().sql).toContain(' OR `users`.`id` = $p0')
	condition.append(sql` OR ${eq(users.id.as('group'), 2n)}`)
	expect(() => request.toSQL()).toThrow(/SELECT alias/u)

	let suffix = sql`'unchanged'u`
	let change = update(session, users)
		.set({ note: sql`${sql.param(suffix)}` })
		.where(eq(users.id, 1n))
	suffix.append(sql` || ${users.name.as('note')}`)
	expect(() => change.toSQL()).toThrow(/SELECT alias/u)
})

test('await and execute run one mutation and propagate execution errors', async ({ signal }) => {
	let run = vi.fn<Session['run']>().mockResolvedValueOnce(undefined)
	let deletion = remove({ ...session, run }, users).where(eq(users.id, 3n))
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

test('returning() uses one native write and maps fields by physical name regardless of result order', async ({
	signal,
}) => {
	let execute = vi.fn<Session['execute']>().mockResolvedValue([{ id: 1n, display_name: 'Ada' }])
	let base = insert({ ...session, execute }, users, 'insert').values(row)
	let selected = base.returning({ label: users.name, key: users.id, alsoLabel: users.name })
	expect(selected.toSQL().sql).toMatch(/ RETURNING `display_name`, `id`$/u)
	expect(base.toSQL().sql).not.toContain('RETURNING')
	expect(execute).not.toHaveBeenCalled()
	expect(await selected.execute({ signal, timeout: 500 })).toEqual([
		{ label: 'Ada', key: 1n, alsoLabel: 'Ada' },
	])
	expect(execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), { signal, timeout: 500 })
})

test('returning() rejects expressions, ambiguous column aliases and foreign columns before writing', () => {
	let execute = vi.fn<Session['execute']>()
	let sameName = ydbTable('users', { id: uint64().primaryKey() })
	let base = remove({ ...session, execute }, users).where(eq(users.id, 1n))
	expect(() => base.returning({})).toThrow(/at least one column/u)
	expect(() => base.returning({ id: sameName.id })).toThrow(/target table column/u)
	expect(() => base.returning({ label: users.id.as('display_name') })).toThrow(
		/target table column/u
	)
	expect(() => base.returning({ id: sql`1ul` })).toThrow(/target table column/u)
	expect(execute).not.toHaveBeenCalled()
})

test('awaiting returning() does not retry failed writes', async () => {
	let failure = new Error('unknown write outcome')
	let execute = vi.fn<Session['execute']>().mockRejectedValue(failure)
	let query = update({ ...session, execute }, users)
		.set({ note: null })
		.where(eq(users.id, 9n))
	await expect(query.returning()).rejects.toBe(failure)
	expect(execute).toHaveBeenCalledTimes(1)
})

test('only an empty record can request a default-only row', () => {
	let items = ydbTable('items', { id: uint32().primaryKey().default(1) })
	let builder = insert(session, items, 'insert')
	expect(() => builder.values(new Date())).toThrow(/plain object/u)
	expect(() => builder.values([{}, new Map()])).toThrow(/plain object/u)
	expect(() => builder.values(Object.create({ id: 2 }))).toThrow(/plain object/u)
	expect(builder.values(Object.create(null)).toSQL()).toEqual(builder.values({}).toSQL())
})

test('INSERT SELECT validates the projected shape and never runs local defaults', () => {
	let make = vi.fn(() => 42n)
	let items = ydbTable('items', {
		id: uint64().primaryKey(),
		code: uint64().notNull().$defaultFn(make),
	})
	let source = select(session, { id: users.id }).from(users)
	expect(() => insert(session, items, 'insert').select(source)).toThrow(/client-generated/u)
	expect(make).not.toHaveBeenCalled()
	expect(() => insert(session, items, 'upsert').select(source)).toThrow(/explicit value/u)
	expect(() => insert(session, items, 'replace').select(source)).toThrow(/code/u)
	expect(() =>
		insert(session, users, 'insert').select(
			select(session, { id: users.id, other: users.name }).from(users)
		)
	).toThrow(/Unknown target/u)
	expect(() =>
		insert(session, users, 'insert').select(
			select(session, { id: users.name, name: users.name }).from(users)
		)
	).toThrow(/storage/u)
	expect(() => insert(session, users, 'insert').select({})).toThrow(/YDB SELECT/u)
	expect(session.all).not.toHaveBeenCalled()
})

test('UPDATE FROM rejects unknown sources, missing keys and ambiguous self joins', () => {
	let posts = ydbTable('posts', { id: uint64().primaryKey(), title: text() })
	let matches = eq(users.id, posts.id)
	expect(() =>
		update(session, users)
			.set({ name: sql`${posts.title.as('full_name')} || '!'u` })
			.from(posts)
			.where(matches)
	).toThrow(/SELECT alias/u)
	let keyless = ydbTable('data', { name: text() })
	expect(() =>
		update(session, keyless)
			.set({ name: users.name })
			.from(users)
			.where(sql`true`)
	).toThrow(/primary key/u)
	expect(() =>
		update(session, users)
			.set({ name: posts.title })
			.where(sql`true`)
	).toThrow(/FROM source/u)
	expect(() =>
		update(session, users)
			.set({ name: users.name })
			.from(users)
			.where(sql`true`)
	).toThrow(/alias/u)
	expect(() => update(session, users).set({ name: posts.id }).from(posts).where(matches)).toThrow(
		/storage/u
	)
})
