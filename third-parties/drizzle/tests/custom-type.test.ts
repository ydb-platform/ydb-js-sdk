import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, customType, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('custom codecs survive YDB defaults, RETURNING, derived filters and compatible UNION branches', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	type Money = { cents: bigint }
	let money = customType<{ data: Money; driverData: bigint }>({
		dataType: () => 'Int64',
		toDriver: (value) => value.cents,
		fromDriver: (cents) => ({ cents }),
	})
	let accounts = ydbTable('dx_custom_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		total: money('balance_cents').notNull().default({ cents: 0n }),
		credit: money(),
	})
	await db.execute(createTable(accounts), { signal })
	try {
		let credit = { cents: 9007199254740993n }
		let initial = await db
			.insert(accounts)
			.values({ id: 1, credit })
			.returning()
			.execute({ signal })
		expect(initial).toEqual([{ id: 1, total: { cents: 0n }, credit }])
		let debits = db.select({ amount: accounts.total }).from(accounts)
		let credits = db.select({ amount: accounts.credit }).from(accounts)
		let all = credits.unionAll(debits).as('payments')
		expect(
			await db.select().from(all).where(eq(all.amount, credit)).execute({ signal })
		).toEqual([{ amount: credit }])
		let updated = await db
			.update(accounts)
			.set({ credit: null })
			.where(eq(accounts.credit, credit))
			.returning()
			.execute({ signal })
		expect(updated).toEqual([{ id: 1, total: { cents: 0n }, credit: null }])

		let incompatible = customType<{ data: Money; driverData: bigint }>({
			dataType: () => 'Int64',
			toDriver: (value) => -value.cents,
			fromDriver: (value) => ({ cents: -value }),
		})
		let reversed = ydbTable('other', { credit: incompatible() })
		let opposite = db.select({ amount: reversed.credit }).from(reversed)
		expect(() => db.select().from(all).unionAll(opposite)).toThrow(/Incompatible/u)
		let changed = await db
			.insert(accounts)
			.values({ id: 1, total: { cents: 5n } })
			.onConflictDoUpdate({ target: accounts.id, set: { credit } })
			.returning()
			.execute({ signal })
		expect(changed).toEqual(initial)
		let sameType = db
			.select({ id: accounts.id, total: accounts.total, credit: accounts.credit })
			.from(accounts)
		expect(await db.upsert(accounts).select(sameType).returning().execute({ signal })).toEqual(
			initial
		)
		let unsafe = db
			.select({ id: accounts.id, credit: reversed.credit })
			.from(accounts)
			.crossJoin(reversed)
		expect(() => db.insert(accounts).select(unsafe)).toThrow(/Incompatible/u)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${accounts}`, { timeout: 5000 })
	}
})
