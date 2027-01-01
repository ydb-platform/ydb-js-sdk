import { asc, defineRelations } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('relational pagination rejects a physical sort key shadowed by a result field', async () => {
	let items = ydbTable('items', {
		id: int32().primaryKey(),
		title: text('display_title'),
		sortKey: int32('title'),
	})
	await using db = drizzle(inject('connectionString'), { relations: defineRelations({ items }) })
	let columns = { title: true } as const
	let read = db.query.items
	expect(() => read.findFirst({ columns, orderBy: { sortKey: 'asc' } })).toThrow(/shadowed/u)
	expect(() => read.findMany({ columns, orderBy: (t) => asc(t.sortKey) })).toThrow(/shadowed/u)
	expect(() =>
		read.findFirst({ columns: { id: true }, orderBy: { sortKey: 'asc' } })
	).not.toThrow()
	expect(() => read.findFirst({ columns, orderBy: { title: 'asc' } })).not.toThrow()
})
