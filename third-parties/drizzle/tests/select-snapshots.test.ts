import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { alias, createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('derived reads and set operations capture embedded SELECTs before later pagination', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('snapshot_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
	})
	await db.execute(createTable(items), { signal })
	try {
		await db
			.insert(items)
			.values([{ id: 1 }, { id: 2 }, { id: 3 }])
			.execute({ signal })

		let id = items.id.as('chosen_id')
		let inner = db.select({ id }).from(items).where(gt(items.id, 1)).orderBy(id)
		let condition = inArray(items.id, inner)
		let outer = db.select().from(items).where(condition)
		let saved = outer.as('saved')
		let named = db.$with('named').as(outer)
		let raw = db
			.select()
			.from(items)
			.where(sql`${items.id} in ${inner}`)
			.as('raw')
		let peer = alias(items, 'peer')
		let through = db
			.select({ id: items.id })
			.from(items)
			.innerJoin(peer, eq(items.id, peer.id))
			.where(inArray(peer.id, inner))
			.as('joined')
		let union = db
			.select()
			.from(items)
			.where(eq(items.id, 1))
			.unionAll(db.select().from(items).where(condition))

		inner.limit(1)
		let expected = [{ id: 2 }, { id: 3 }]
		expect(await db.select().from(saved).orderBy(saved.id).execute({ signal })).toEqual(
			expected
		)
		expect(
			await db.with(named).select().from(named).orderBy(named.id).execute({ signal })
		).toEqual(expected)
		expect(await db.select().from(raw).orderBy(raw.id).execute({ signal })).toEqual(expected)
		expect(await db.select().from(through).orderBy(through.id).execute({ signal })).toEqual(
			expected
		)
		expect(await union.orderBy(items.id).execute({ signal })).toEqual([{ id: 1 }, ...expected])
		expect(await outer.execute({ signal })).toEqual([{ id: 2 }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})

test('snapshots retain nested CTE identities and late predicate validation', async () => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('items', { id: int32().primaryKey() })
	let one = db.$with('ids').as(db.select().from(items).where(eq(items.id, 1)))
	let other = db.$with('ids').as(db.select().from(items).where(eq(items.id, 2)))
	let inner = db.select().from(one)
	let late = sql`true`
	let request = db
		.select()
		.from(items)
		.where(and(inArray(items.id, inner), late))
	let saved = db.$with('saved').as(request)
	let read = db.with(one, saved).select().from(saved)
	let copy = db.with(one).upsert(items).select(request)
	let initial = read.toSQL()
	let insertion = copy.toSQL()
	inner.limit(1)
	expect(read.toSQL()).toEqual(initial)
	expect(copy.toSQL()).toEqual(insertion)
	expect(() => db.with(other, saved).select().from(saved).toSQL()).toThrow(/Missing with/u)
	late.append(sql` OR ${eq(items.id.as('id'), 2)}`)
	expect(() => read.toSQL()).toThrow(/alias/u)
})
