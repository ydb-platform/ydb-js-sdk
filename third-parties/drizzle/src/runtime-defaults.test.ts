import { eq, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createTable, int32, primaryKey, text, ydbTable } from './core.ts'
import { compile } from './dialect.ts'
import { insert, update } from './mutations.ts'
import type { Session } from './session.ts'

let writer = {
	all: vi.fn<Session['all']>(),
	run: vi.fn<Session['run']>().mockResolvedValue(undefined),
	execute: vi.fn<Session['execute']>(),
}

test('generators are evaluated once after validation and shared by returning and execution', async () => {
	let id = 0
	let rows = ydbTable('rows', {
		id: int32()
			.primaryKey()
			.$defaultFn(() => ++id),
		name: text().notNull(),
	})
	let build = insert(writer, rows, 'insert')
	expect(() => build.values([{ name: 'ok' }, {}])).toThrow(/name/u)
	expect(id).toBe(0)
	let statement = build.values([
		{ name: 'one' },
		{ name: 'two', id: 10 },
		{ name: 'three', id: undefined },
	])
	expect(id).toBe(2)
	let bound = statement.toSQL()
	expect(bound.params.map((p) => p.value)).toEqual([1, 'one', 10, 'two', 2, 'three'])
	expect(statement.returning().toSQL().params).toEqual(bound.params)
	await statement
	expect(id).toBe(2)
	expect(compile(createTable(rows)).sql).not.toContain('DEFAULT')
})

test('inherited getters do not silently trigger generated values', () => {
	let make = vi.fn(() => 'member')
	let rows = ydbTable('rows', {
		id: int32().primaryKey(),
		role: text().notNull().$defaultFn(make),
	})
	class Person {
		id = 1
		get role() {
			return 'viewer'
		}
	}
	expect(() => insert(writer, rows, 'insert').values(new Person())).toThrow(/own property/u)
	let changes = ydbTable('changes', {
		role: text().notNull(),
		stamp: text().$onUpdate(make),
	})
	class Patch {
		get role() {
			return 'editor'
		}
	}
	expect(() => update(writer, changes).set(new Patch())).toThrow(/"role" as an own property/u)
	expect(make).not.toHaveBeenCalled()
})

test('invalid update functions and insert defaults fail before any query', () => {
	let fn = () => 1
	expect(() => int32().default(0).$defaultFn(fn)).toThrow(/already/u)
	expect(() => int32().$defaultFn(fn).default(0)).toThrow(/already/u)
	expect(() => int32().$onUpdate(fn).$onUpdate(fn)).toThrow(/already/u)
	expect(() =>
		ydbTable('rows', { id: int32().$onUpdate(fn) }, (t) => [primaryKey({ columns: [t.id] })])
	).toThrow(/Primary key/u)
	let bad = ydbTable('rows', {
		id: int32()
			.primaryKey()
			.$defaultFn(() => undefined),
	})
	expect(() => insert(writer, bad, 'insert').values({})).toThrow(/id/u)
	let asyncUpdate = ydbTable('rows', { n: int32().$onUpdate(() => Promise.resolve(1)) })
	expect(() => update(writer, asyncUpdate).set({})).toThrow(/synchronous/u)
	let reason = new Error('No ID available')
	let failed = ydbTable('rows', {
		id: int32().$defaultFn(() => {
			throw reason
		}),
	})
	expect(() => insert(writer, failed, 'insert').values({})).toThrow(reason)
})

test('explicit values win over generators and an omitted upsert value is ambiguous', () => {
	let omitted = vi.fn(() => sql`1`)
	let rows = ydbTable('rows', { id: int32().primaryKey(), n: int32().$onUpdate(omitted) })
	expect(() => insert(writer, rows, 'upsert').values({ id: 1 })).toThrow(/explicit value/u)
	expect(() => insert(writer, rows, 'replace').values({ id: 1 })).toThrow(/n/u)
	expect(() => update(writer, rows).set(new Map())).toThrow(/plain object/u)
	insert(writer, rows, 'insert').values({ id: 1, n: null })
	update(writer, rows).set({ n: 0 }).where(eq(rows.id, 1))
	expect(omitted).not.toHaveBeenCalled()
})
