import { defineRelations, eq, inArray, max, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { alias, bigserial, createTable, int64, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('integer modes preserve signed and unsigned boundaries through writes, filters and relations', async ({
	signal,
}) => {
	let name = 'accounts_' + crypto.randomUUID().replaceAll('-', '')
	let accounts = ydbTable(name, {
		id: bigserial('user_id', { mode: 'number' }).primaryKey(),
		external: uint64({ mode: 'string' }).notNull(),
		balance: int64({ mode: 'number' }).notNull().default(-1),
		amount: int64({ mode: 'string' }),
	})
	let relations = defineRelations({ accounts })
	await using db = drizzle(inject('connectionString'), { relations })
	let external = '18446744073709551615'
	let amount = '-9223372036854775808'
	await db.execute(createTable(accounts), { signal })
	try {
		let [row] = await db
			.insert(accounts)
			.values({ external, amount })
			.returning()
			.execute({ signal })
		expect(row).toEqual({ id: expect.any(Number), external, balance: -1, amount })
		let copy = alias(accounts, 'copy')
		expect(
			await db
				.select()
				.from(copy)
				.where(inArray(copy.external, [external]))
				.execute({ signal })
		).toEqual([row])
		let grouped = db
			.$with('grouped')
			.as(db.select({ top: max(accounts.external).as('max_id') }).from(accounts))
		expect(
			await db
				.with(grouped)
				.select()
				.from(grouped)
				.where(eq(grouped.top, external))
				.execute({ signal })
		).toEqual([{ top: external }])
		let update = { balance: Number.MAX_SAFE_INTEGER, amount: null }
		await db.update(accounts).set(update).where(eq(accounts.id, row!.id)).execute({ signal })
		expect(
			await db.query.accounts.findFirst({ where: { external } }).execute({ signal })
		).toEqual({ ...row, ...update })
		let raw = ydbTable(name, {
			id: bigserial('user_id', { mode: 'string' }),
			external: uint64(),
			balance: int64(),
		})
		expect(await db.select().from(raw).execute({ signal })).toEqual([
			{ id: String(row!.id), external: BigInt(external), balance: BigInt(update.balance) },
		])
		await db
			.update(raw)
			.set({ balance: 9007199254740993n })
			.where(eq(raw.id, String(row!.id)))
			.execute({ signal })
		await expect(db.select().from(accounts).execute({ signal })).rejects.toThrow(
			/safe integer/u
		)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${accounts}`, { timeout: 5000 })
	}
})

test('unsafe and malformed integer inputs fail before YQL execution', async () => {
	let data = ydbTable('data', {
		id: uint64({ mode: 'number' }).primaryKey(),
		value: int64({ mode: 'string' }),
	})
	await using db = drizzle(inject('connectionString'))
	for (let id of [-1, 0.1, 2 ** 53, Infinity, NaN]) {
		expect(() => db.insert(data).values({ id }).toSQL()).toThrow(RangeError)
	}
	for (let value of ['', ' ', '1.1', '0xFF', '1e3', '9223372036854775808']) {
		expect(() => db.select().from(data).where(eq(data.value, value)).toSQL()).toThrow(
			/integer/u
		)
	}
	expect(() => int64({ mode: 'toString' })).toThrow(/mode/u)
	expect(() => bigserial('id', { mode: 'invalid' })).toThrow(/mode/u)
})
