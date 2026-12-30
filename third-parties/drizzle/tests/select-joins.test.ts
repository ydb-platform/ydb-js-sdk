import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { alias, createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('RIGHT and FULL preserve unmatched rows while CROSS produces every pair', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let data = ydbTable('drizzle_join_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		peer: int32(),
		label: text(),
	})
	let a = alias(data, 'a')
	let b = alias(data, 'b')
	let c = alias(data, 'c')
	await db.execute(createTable(data), { signal })
	try {
		await db
			.insert(data)
			.values([
				{ id: 1, peer: 2 },
				{ id: 2, peer: null },
			])
			.execute({ signal })
		let full = await db
			.select({
				leftId: a.id,
				rightId: b.id,
				first: { label: a.label },
				second: { label: b.label },
			})
			.from(a)
			.fullJoin(b, eq(a.peer, b.id))
			.execute({ signal })
		expect(full).toHaveLength(3)
		expect(full).toEqual(
			expect.arrayContaining([
				{ leftId: 1, rightId: 2, first: { label: null }, second: { label: null } },
				{ leftId: 2, rightId: null, first: { label: null }, second: null },
				{ leftId: null, rightId: 1, first: null, second: { label: null } },
			])
		)
		let right = await db
			.select()
			.from(a)
			.innerJoin(b, eq(a.id, b.id))
			.rightJoin(c, (fields) => eq(fields.b.peer, fields.c.id))
			.orderBy(c.id)
			.execute({ signal })
		expect(right).toHaveLength(2)
		expect(right[0]).toMatchObject({ a: null, b: null, c: { id: 1 } })
		expect(right[1]).toMatchObject({ a: { id: 1 }, b: { id: 1 }, c: { id: 2 } })
		let pairs = await db
			.select({ x: a.id, y: b.id })
			.from(a)
			.crossJoin(b)
			.orderBy(a.id, b.id)
			.execute({ signal })
		expect(pairs).toEqual([
			{ x: 1, y: 1 },
			{ x: 1, y: 2 },
			{ x: 2, y: 1 },
			{ x: 2, y: 2 },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${data}`, { timeout: 5000 })
	}
})
