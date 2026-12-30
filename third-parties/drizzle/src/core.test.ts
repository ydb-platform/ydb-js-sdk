import { Bool, Double, Int32, Int64, Text, Timestamp, Uint32, Uint64 } from '@ydbjs/value/primitive'
import {
	aliasedTable,
	defineRelations,
	eq,
	getColumnTable,
	getTableColumns,
	getTableName,
} from 'drizzle-orm'
import { expect, test } from 'vitest'

import { compile } from './dialect.ts'
import {
	boolean,
	double,
	getTableConfig,
	int32,
	int64,
	primaryKey,
	text,
	timestamp,
	uint32,
	uint64,
	ydbTable,
} from './core.ts'

test('YDB columns bind the exact YDB parameter types', () => {
	let events = ydbTable('events', {
		id: uint64().primaryKey(),
		code: uint32(),
		delta: int32(),
		offset: int64(),
		active: boolean(),
		amount: double(),
		label: text(),
		createdAt: timestamp('created_at'),
	})
	for (let [field, value, Type] of [
		[events.id, 2n ** 64n - 1n, Uint64],
		[events.code, 2 ** 32 - 1, Uint32],
		[events.delta, -(2 ** 31), Int32],
		[events.offset, -(2n ** 63n), Int64],
		[events.active, false, Bool],
		[events.amount, 1, Double],
		[events.label, 'test', Text],
		[events.createdAt, Temporal.Instant.fromEpochMilliseconds(0), Timestamp],
	] as const) {
		let encoded = field.mapToDriverValue(value)
		expect(encoded).toBeInstanceOf(Type)
	}
})

test('YDB columns reject invalid parameters without narrowing or coercion', () => {
	let items = ydbTable('items', { id: uint64(), count: uint32(), time: timestamp() })
	expect(() => items.id.mapToDriverValue(-1n)).toThrow(RangeError)
	expect(() => items.id.mapToDriverValue(2n ** 64n)).toThrow(RangeError)
	expect(() => items.id.mapToDriverValue(1)).toThrow(TypeError)
	expect(() => items.count.mapToDriverValue(2 ** 32)).toThrow(RangeError)
	expect(() => items.count.mapToDriverValue(0.5)).toThrow(RangeError)
	expect(() => items.time.mapToDriverValue(Temporal.Instant.fromEpochNanoseconds(1n))).toThrow(
		RangeError
	)
})

test('Drizzle resolves aliases and relation keys using YDB table metadata', () => {
	let id = uint64()
	let users = ydbTable('users', { id: id.primaryKey(), managerId: id })
	let posts = ydbTable('posts', { userId: uint64('user_id') })
	let relations = defineRelations({ users, posts }, (r) => ({
		users: { posts: r.many.posts() },
		posts: { author: r.one.users({ from: r.posts.userId, to: r.users.id }) },
	}))
	expect(relations.users.relations.posts.targetTable).toBe(posts)
	expect(getTableColumns(users).id).toBe(users.id)
	expect(users.id.primary).toBe(true)
	expect(users.id.notNull).toBe(true)
	expect(users.managerId.name).toBe('managerId')
	expect(users.managerId.notNull).toBe(false)
	let p = aliasedTable(posts, 'p')
	expect(getTableName(getColumnTable(p.userId))).toBe('p')
	let query = compile(eq(p.userId, 42n))
	expect(query.sql).toBe('`p`.`user_id` = $p0')
	expect(query.params[0]).toBeInstanceOf(Uint64)
})

test('YDB table rejects duplicate physical column names', () => {
	expect(() => ydbTable('users', { id: uint64(), duplicate: text('id') })).toThrow(
		/Duplicate column "id"/u
	)
})

test('primary key order is independent of property order and physical column names', () => {
	let users = ydbTable(
		'users',
		{
			userId: uint64('user_id').notNull(),
			managerId: uint64('manager_id').notNull(),
			tenantId: uint64('tenant_id').notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenantId, t.userId], name: 'users_pk' })]
	)

	let { primaryKeys } = getTableConfig(users)
	expect(primaryKeys).toHaveLength(1)
	expect(primaryKeys[0]!.name).toBe('users_pk')
	expect(primaryKeys[0]!.columns.map((c) => c.name)).toEqual(['tenant_id', 'user_id'])
	expect(primaryKeys[0]!.columns[0]).toBe(users.tenantId)
	expect(users.tenantId.primary).toBe(true)
	expect(users.userId.primary).toBe(true)
	expect(users.managerId.primary).toBe(false)
})

test('inline key declarations keep their order and cannot be mixed with a table key', () => {
	let fields = { a: uint64().primaryKey(), b: uint64().primaryKey() }
	let table = ydbTable('items', fields)
	expect(getTableConfig(table).primaryKeys[0]!.columns).toEqual([table.a, table.b])
	expect(() => ydbTable('items', fields, (t) => [primaryKey({ columns: [t.b, t.a] })])).toThrow(
		/inline/u
	)
})

test('invalid primary keys fail while declaring the schema', () => {
	let fields = { id: uint64() }
	let other = ydbTable('items', fields)
	expect(() => ydbTable('items', fields, () => [primaryKey({ columns: [] })])).toThrow(
		/at least one/u
	)
	expect(() => ydbTable('items', fields, (t) => [primaryKey({ columns: [t.id, t.id] })])).toThrow(
		/Duplicate/u
	)
	expect(() => ydbTable('items', fields, () => [primaryKey({ columns: [other.id] })])).toThrow(
		/belong/u
	)
	expect(() =>
		ydbTable('items', fields, (t) => [primaryKey({ columns: [t.id.as('id')] })])
	).toThrow(/belong/u)
	expect(() =>
		ydbTable('items', fields, (t) => [
			primaryKey({ columns: [t.id] }),
			primaryKey({ columns: [t.id] }),
		])
	).toThrow(/one primary key/u)
})
