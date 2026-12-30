import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { text, uint32, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB writes preserve omitted fields and apply explicit nulls', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let users = ydbTable('drizzle_writes_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		name: text('display_name').notNull(),
		score: uint32(),
	})
	let read = () =>
		db.execute(sql`SELECT id, display_name, score FROM ${users} ORDER BY id`, { signal })
	await db.execute(
		sql`CREATE TABLE ${users} (
		id Uint64 NOT NULL, display_name Utf8 NOT NULL, score Uint32, PRIMARY KEY (id)
	)`,
		{ signal }
	)
	try {
		await db
			.insert(users)
			.values([
				{ id: 1n, name: "Ann's", score: 12 },
				{ id: 2n, name: 'Bob', score: null },
			])
			.execute({ signal })
		expect(await read()).toEqual([
			{ id: 1n, display_name: "Ann's", score: 12 },
			{ id: 2n, display_name: 'Bob', score: null },
		])

		await db
			.upsert(users)
			.values({ id: 1n, name: 'Alice', score: undefined })
			.execute({ signal })
		await db.update(users).set({ score: 7 }).where(eq(users.id, 2n)).execute({ signal })
		expect(await read()).toEqual([
			{ id: 1n, display_name: 'Alice', score: 12 },
			{ id: 2n, display_name: 'Bob', score: 7 },
		])

		await db.replace(users).values({ id: 1n, name: 'Carol', score: null }).execute({ signal })
		await db.delete(users).where(eq(users.id, 2n)).execute({ signal })
		expect(await read()).toEqual([{ id: 1n, display_name: 'Carol', score: null }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${users}`, { signal: AbortSignal.timeout(5000) })
	}
})
