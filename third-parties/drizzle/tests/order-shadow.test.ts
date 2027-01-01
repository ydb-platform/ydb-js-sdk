import { asc, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { text, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('generated projection aliases cannot shadow a physical sort key', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('ordered_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		label: text('c0'),
	})
	let collision = eq(items.id.as('c0'), 1n)
	expect(() =>
		db
			.select()
			.from(items)
			.where(sql`${sql.param(collision)}`)
	).toThrow(/alias/u)

	await db.execute(sql`CREATE TABLE ${items} (id Uint64 NOT NULL, c0 Utf8, PRIMARY KEY (id))`, {
		signal,
	})
	try {
		await db.execute(sql`UPSERT INTO ${items} (id, c0) VALUES (1ul, 'Z'u), (2ul, 'A'u)`, {
			signal,
		})
		let first = await db
			.select({ id: items.id })
			.from(items)
			.orderBy(asc(items.label))
			.limit(1)
			.execute({ signal })
		expect(first).toEqual([{ id: 2n }])

		let wrapped = sql`${sql.param(asc(items.label))}`
		let wrappedRows = await db
			.select({ id: items.id })
			.from(items)
			.orderBy(wrapped)
			.limit(1)
			.execute({ signal })
		expect(wrappedRows).toEqual([{ id: 2n }])

		let key = items.id.as('c0')
		let amount = sql<bigint>`${items.id}`.as('c0')
		for (let id of [key, amount]) {
			expect(() => db.select({ id }).from(items).orderBy(asc(items.label)).toSQL()).toThrow(
				/shadowed/u
			)
			expect(() => db.select({ id }).from(items).orderBy(asc(id)).toSQL()).not.toThrow()
		}
		let renamed = await db
			.select({ id: key, label: items.label })
			.from(items)
			.orderBy(wrapped)
			.limit(1)
			.execute({ signal })
		expect(renamed).toEqual([{ id: 2n, label: 'A' }])
		expect(() =>
			db
				.select({ id: items.id })
				.from(items)
				.orderBy(asc(items.label.as('c0')))
				.toSQL()
		).toThrow(/alias/u)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
