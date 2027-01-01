import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { createTable, primaryKey, text, uint64, vector, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('onConflictDoUpdate inserts new rows unchanged and applies only set to matching rows', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let updates = 0
	let clients = ydbTable(
		'conflict_update_' + crypto.randomUUID().replaceAll('-', ''),
		{
			tenant: uint64('tenant_id').notNull(),
			id: uint64('client_id'),
			owner: text('owner_name').notNull(),
			email: text(),
			token: text('api_token'),
			status: text().notNull().default('active'),
			rev: uint64()
				.notNull()
				.default(1n)
				.$onUpdate(() => BigInt(++updates)),
			embedding: vector('emb', { type: 'float', dimensions: 2 }),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let target = [clients.tenant, clients.id]
	let id = 9007199254740993n
	let existing = {
		tenant: 1n,
		id,
		owner: 'Ada',
		email: 'ada',
		token: 'old',
		status: 'paused',
		rev: 9n,
	}
	let fresh = { tenant: 2n, id, owner: 'Bob', email: 'bob' }
	let patch = { token: 'renewed', email: null, embedding: new Float32Array([0.25, 1.5]) }
	await db.execute(createTable(clients), { signal })
	try {
		await db.insert(clients).values(existing).execute({ signal })
		let mixed = db
			.insert(clients)
			.values([{ ...fresh, tenant: 1n }, fresh])
			.onConflictDoUpdate({ target, set: patch })
		let result = await mixed.returning().execute({ signal })
		let expected = [
			{ ...existing, ...patch },
			{ ...fresh, token: null, status: 'active', rev: 1n, embedding: null },
		]
		expect(result).toHaveLength(2)
		expect(result).toEqual(expect.arrayContaining(expected))
		expect(updates).toBe(0)
		let invalid = db
			.insert(clients)
			.values([fresh, { ...fresh, owner: 'different' }])
			.onConflictDoUpdate({ target, set: { owner: 'must not apply' } })
		await expect(invalid.returning().execute({ signal })).rejects.toThrow(
			/Duplicate conflict key/u
		)
		expect(await db.select().from(clients).orderBy(clients.tenant).execute({ signal })).toEqual(
			expected
		)
		let source = db
			.$with('owner')
			.as(db.select({ name: clients.owner }).from(clients).where(eq(clients.tenant, 1n)))
		let copied = db
			.with(source)
			.insert(clients)
			.values({
				tenant: 3n,
				id,
				owner: sql`Unwrap((SELECT name FROM ${source}))`,
			})
		let inserted = await copied
			.onConflictDoUpdate({ target, set: { owner: 'taken' } })
			.returning({ name: clients.owner })
			.execute({ signal })
		expect(inserted).toEqual([{ name: 'Ada' }])
		expect(
			await copied.onConflictDoNothing({ target }).returning().execute({ signal })
		).toEqual([])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${clients}`, { timeout: 5000 })
	}
})

test('an insert replayed after a concurrent insert updates the patch and preserves the winner', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	await using other = drizzle({ driver: db.$client.driver })
	let items = ydbTable('conflict_replay_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		owner: text().notNull(),
		status: text().notNull(),
		token: text(),
	})
	let target = items.id
	let first = { id: 1n, owner: 'Ada', status: 'created' }
	let attempted = { id: 1n, owner: 'Bob', status: 'initial' }
	let set = { status: 'renewed', token: 'v2' }
	await db.execute(createTable(items), { signal })
	try {
		let owners: (string | undefined)[] = []
		let result = await db.transaction(
			async (tx) => {
				let [before] = await tx.select().from(items).where(eq(items.id, 1n))
				owners.push(before?.owner)
				if (owners.length === 1) {
					await other.insert(items).values(first).execute({ signal })
				}
				return tx
					.insert(items)
					.values(attempted)
					.onConflictDoUpdate({ target, set })
					.returning()
			},
			{ signal }
		)
		expect(owners[0]).toBeUndefined()
		expect(owners.at(-1)).toBe(first.owner)
		expect(result).toEqual([{ ...first, ...set }])
		expect(await other.select().from(items).execute({ signal })).toEqual(result)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
