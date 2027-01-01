import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, text, uint64, vector, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB RETURNING projects inserted, updated and deleted rows with column codecs', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let users = ydbTable('drizzle_returning_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		name: text('display_name').notNull(),
		embedding: vector('user_vector', { type: 'float', dimensions: 2 }),
	})
	await db.execute(createTable(users), { signal })
	try {
		let first = { id: 1n, name: 'Ada', embedding: new Float32Array([0.25, -0.75]) }
		let second = { id: 2n, name: 'Bob', embedding: null }
		let inserted = await db
			.insert(users)
			.values([first, second])
			.returning()
			.execute({ signal })
		expect(inserted).toHaveLength(2)
		expect(inserted).toEqual(expect.arrayContaining([first, second]))

		let upserted = await db
			.upsert(users)
			.values({ id: 1n, name: 'Ann' })
			.returning({ data: users.embedding, label: users.name })
			.execute({ signal })
		expect(upserted).toEqual([{ data: first.embedding, label: 'Ann' }])

		let key = eq(users.id, 1n)
		let updated = await db
			.update(users)
			.set({ name: 'Alice' })
			.where(key)
			.returning({ label: users.name, id: users.id })
			.execute({ signal })
		expect(updated).toEqual([{ label: 'Alice', id: 1n }])
		let replacement = { id: 1n, name: 'Lin', embedding: null }
		let replaced = await db.replace(users).values(replacement).returning().execute({ signal })
		expect(replaced).toEqual([replacement])

		let removed = await db.delete(users).where(key).returning().execute({ signal })
		expect(removed).toEqual([replacement])
		expect(await db.delete(users).where(key).returning().execute({ signal })).toEqual([])
		expect(await db.select().from(users).execute({ signal })).toEqual([second])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${users}`, { timeout: 5000 })
	}
})
