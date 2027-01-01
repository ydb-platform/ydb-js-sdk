import { defineRelations, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('computed relational extras cannot redirect ordering to a different expression', async () => {
	let items = ydbTable('items', { id: int32().primaryKey(), rating: int32() })
	await using db = drizzle(inject('connectionString'), { relations: defineRelations({ items }) })
	let extras = { rating: sql<number>`${items.id} * 2` }
	expect(() =>
		db.query.items.findFirst({
			columns: { id: true },
			extras,
			orderBy: { rating: 'asc' },
		})
	).toThrow(/shadowed/u)
})
