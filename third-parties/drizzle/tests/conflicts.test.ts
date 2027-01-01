import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { createTable, primaryKey, text, uint64, uniqueIndex, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('onConflictDoNothing skips matching composite keys and returns only new rows', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let people = ydbTable(
		'conflict_skip_' + crypto.randomUUID().replaceAll('-', ''),
		{
			tenant: uint64('tenant_id').notNull(),
			id: uint64('user_id'),
			owner: text('full_name').notNull(),
			email: text(),
			role: text().notNull().default('viewer'),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] }), uniqueIndex('by_email').on(t.email)]
	)
	let target = [people.id, people.tenant]
	let id = 9007199254740993n
	let existing = { tenant: 1n, id, owner: 'Ada', email: 'ada' }
	let attempted = { ...existing, owner: 'Different', email: null }
	let fresh = { tenant: 2n, id, owner: 'Bob', email: null }
	await db.execute(createTable(people), { signal })
	try {
		await db.insert(people).values(existing).execute({ signal })
		let saved = await db
			.insert(people)
			.values([attempted, fresh])
			.onConflictDoNothing({ target })
			.returning()
			.execute({ signal })
		expect(saved).toEqual([{ ...fresh, role: 'viewer' }])
		let repeat = db.insert(people).values(attempted).onConflictDoNothing({ target })
		expect(await repeat.returning().execute({ signal })).toEqual([])
		await expect(
			db
				.insert(people)
				.values([{ ...existing, tenant: 3n }])
				.onConflictDoNothing({ target })
				.execute({ signal })
		).rejects.toThrow(/PRECONDITION_FAILED/u)
		async function checkDuplicate(duplicate: typeof existing | typeof fresh) {
			let invalid = db
				.insert(people)
				.values([duplicate, { ...duplicate, owner: 'other' }])
				.onConflictDoNothing({ target })
			await expect(invalid.execute({ signal })).rejects.toThrow(/Duplicate conflict key/u)
		}
		await checkDuplicate(existing)
		await checkDuplicate({ ...fresh, tenant: 4n })
		expect(await db.select().from(people).orderBy(people.tenant).execute({ signal })).toEqual([
			{ ...existing, role: 'viewer' },
			{ ...fresh, role: 'viewer' },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${people}`, { timeout: 5000 })
	}
})

test('competing inserts return one winner and honor writes in the same transaction', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	await using other = drizzle({ driver: db.$client.driver })
	let items = ydbTable('conflict_race_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		owner: text().notNull(),
	})
	let target = items.id
	await db.execute(createTable(items), { signal })
	try {
		let attempts = await Promise.all(
			[db, other].map((client, i) =>
				client
					.insert(items)
					.values({ id: 1n, owner: 'owner' + i })
					.onConflictDoNothing({ target })
					.returning()
					.execute({ signal })
			)
		)
		let winners = attempts.flat()
		expect(winners).toHaveLength(1)
		expect(await other.select().from(items).execute({ signal })).toEqual(winners)
		let cause = new Error('rollback')
		await expect(
			db.transaction(
				async (tx) => {
					let original = { id: 2n, owner: 'first' }
					await tx.insert(items).values(original)
					let skipped = await tx
						.insert(items)
						.values({ id: 2n, owner: 'second' })
						.onConflictDoNothing({ target })
						.returning()
					expect(skipped).toEqual([])
					await tx
						.insert(items)
						.values({ id: 3n, owner: 'third' })
						.onConflictDoNothing({ target })
					throw cause
				},
				{ signal }
			)
		).rejects.toBe(cause)
		expect(await other.select().from(items).execute({ signal })).toEqual(winners)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
