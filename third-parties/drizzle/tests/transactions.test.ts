import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query'
import { TransactionRollbackError, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { text, uint64, ydbTable } from '../src/core.ts'
import { type YdbTransaction, drizzle } from '../src/index.ts'

test('transaction reads its own writes and another pool observes only committed data', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using client = new QueryClient(driver, { poolOptions: { maxSize: 1 } })
	await using db = drizzle({ queryClient: client })
	await using observer = drizzle({ driver })
	let items = ydbTable('drizzle_tx_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		name: text().notNull(),
	})
	await db.execute(
		sql`CREATE TABLE ${items} (id Uint64 NOT NULL, name Utf8 NOT NULL, PRIMARY KEY (id))`,
		{ signal }
	)
	try {
		let row = { id: 1n, name: 'first' }
		let inside = await db.transaction(
			async (tx) => {
				await tx.insert(items).values(row)
				return tx.select().from(items).where(eq(items.id, row.id))
			},
			{ signal }
		)
		expect(inside).toEqual([row])
		await expect(
			db.transaction(
				async (tx) => {
					await tx.update(items).set({ name: 'changed' }).where(eq(items.id, row.id))
					expect(() => tx.rollback()).toThrow(TransactionRollbackError)
				},
				{ signal }
			)
		).rejects.toBeInstanceOf(TransactionRollbackError)
		let cause = new Error('abort attempt')
		await expect(
			db.transaction(
				async (tx) => {
					await tx.delete(items).where(eq(items.id, row.id))
					throw cause
				},
				{ signal }
			)
		).rejects.toBe(cause)
		expect(await observer.execute(sql`SELECT id, name FROM ${items}`, { signal })).toEqual([
			row,
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})

test('transaction callbacks cannot start an independent operation on their own lease', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let expired: YdbTransaction | undefined
	await db.transaction(
		async (tx) => {
			expired = tx
			await expect(db.execute(sql`SELECT 1`)).rejects.toThrow(/same QueryClient/u)
			await expect(db.transaction(async () => {})).rejects.toThrow(/same QueryClient/u)
			await expect(db.close()).rejects.toThrow(/same QueryClient/u)
			expect(await tx.execute(sql`SELECT 1 AS n`)).toEqual([{ n: 1 }])
		},
		{ signal, isolation: 'snapshotReadOnly' }
	)
	await expect(expired!.execute(sql`SELECT 1`)).rejects.toThrow(/ended/u)
})

test('a concurrent write replays the read and write together on a fresh transaction', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	await using other = drizzle({ driver: db.$client.driver })
	let counters = ydbTable('drizzle_conflict_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		amount: uint64().notNull(),
	})
	await db.execute(
		sql`CREATE TABLE ${counters} (id Uint64 NOT NULL, amount Uint64 NOT NULL, PRIMARY KEY (id))`,
		{ signal }
	)
	try {
		await db.insert(counters).values({ id: 1n, amount: 0n }).execute({ signal })
		let seen: bigint[] = []
		let key = eq(counters.id, 1n)
		await db.transaction(
			async (tx) => {
				let [row] = await tx.select().from(counters).where(key)
				seen.push(row!.amount)
				if (seen.length === 1) {
					await other.update(counters).set({ amount: 10n }).where(key).execute({ signal })
				}
				await tx
					.update(counters)
					.set({ amount: row!.amount + 1n })
					.where(key)
			},
			{ signal }
		)
		expect(seen[0]).toBe(0n)
		expect(seen.at(-1)).toBe(10n)
		expect(await other.select().from(counters).execute({ signal })).toEqual([
			{ id: 1n, amount: 11n },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${counters}`, { timeout: 5000 })
	}
})

test('explicit rollback overrides a failed statement even when the caller catches rollback', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	await using other = drizzle({ driver: db.$client.driver })
	let counters = ydbTable('drizzle_abort_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64().primaryKey(),
		amount: uint64().notNull(),
	})
	await db.execute(
		sql`CREATE TABLE ${counters} (id Uint64 NOT NULL, amount Uint64 NOT NULL, PRIMARY KEY (id))`,
		{ signal }
	)
	try {
		await db.insert(counters).values({ id: 1n, amount: 0n }).execute({ signal })
		let key = eq(counters.id, 1n)
		let attempts = 0
		let failure: unknown
		let decision: unknown
		let result = db.transaction(
			async (tx) => {
				let [row] = await tx.select().from(counters).where(key)
				if (++attempts === 1) {
					await other.update(counters).set({ amount: 10n }).where(key).execute({ signal })
				}
				try {
					await tx
						.update(counters)
						.set({ amount: row!.amount + 1n })
						.where(key)
					await tx.select().from(counters).where(key)
				} catch (error) {
					failure = error
					try {
						tx.rollback()
					} catch (rollback) {
						decision = rollback
					}
				}
			},
			{ signal }
		)
		await expect(result).rejects.toBeInstanceOf(TransactionRollbackError)
		expect(String(failure)).toMatch(/ABORTED/u)
		expect(decision).toBeInstanceOf(TransactionRollbackError)
		expect(attempts).toBe(1)
		expect(await other.select().from(counters).execute({ signal })).toEqual([
			{ id: 1n, amount: 10n },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${counters}`, { timeout: 5000 })
	}
})
