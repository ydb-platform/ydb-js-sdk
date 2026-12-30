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
import { boolean, double, int32, int64, text, timestamp, uint32, uint64, ydbTable } from './core.ts'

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
