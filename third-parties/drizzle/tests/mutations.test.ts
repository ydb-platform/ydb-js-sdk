import { and, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { primaryKey, text, uint32, uint64, ydbTable } from '../src/core.ts'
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

test('writes target the full key even when the schema declares the columns in reverse order', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let members = ydbTable(
		'drizzle_members_' + crypto.randomUUID().replaceAll('-', ''),
		{
			userId: uint64('user_id'),
			tenantId: uint64('tenant_id').notNull(),
			name: text(),
		},
		(t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
	)
	await db.execute(
		sql`CREATE TABLE ${members} (
		user_id Uint64, tenant_id Uint64 NOT NULL, name Utf8, PRIMARY KEY (tenant_id, user_id)
	)`,
		{ signal }
	)
	try {
		let first = { tenantId: 1n, userId: 7n, name: 'Ada' }
		let second = { tenantId: 2n, userId: 7n, name: 'Lin' }
		let missing = { tenantId: 1n, userId: null, name: 'Guest' }
		await db.insert(members).values([first, second, missing]).execute({ signal })
		await db
			.upsert(members)
			.values({ ...first, name: 'New' })
			.execute({ signal })
		let key = and(eq(members.tenantId, 1n), eq(members.userId, 7n))
		expect(await db.select().from(members).where(key).execute({ signal })).toEqual([
			{ ...first, name: 'New' },
		])
		await db.delete(members).where(key).execute({ signal })
		expect(
			await db.select().from(members).orderBy(members.tenantId).execute({ signal })
		).toEqual([missing, second])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${members}`, { timeout: 5000 })
	}
})
