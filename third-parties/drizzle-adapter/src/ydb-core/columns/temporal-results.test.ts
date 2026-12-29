import { runInNewContext } from 'node:vm'
import { relations, sql } from 'drizzle-orm'
import { fromYdb, toJs } from '@ydbjs/value'
import { Datetime, Interval, Timestamp, Timestamp64, Date as YdbDate } from '@ydbjs/value/primitive'
import { expect, test, vi } from 'vitest'
import { createDatabase } from '../../ydb/createDrizzle.ts'

import {
	date,
	datetime,
	dyNumber,
	integer,
	interval,
	interval64,
	text,
	timestamp,
	timestamp64,
	ydbTable,
} from '../../schema.ts'
import { currentUtcDate, currentUtcDatetime, currentUtcTimestamp } from '../../sql.ts'

let table = ydbTable('ledger', {
	day: date('day'),
	at: datetime('at'),
	created: timestamp('created'),
	elapsed: interval('elapsed'),
	amount: dyNumber('amount'),
	long: interval64('long'),
})

test.for(['typed', 'decoded', 'native'] as const)(
	'maps date and interval result fields from %s results',
	async (mode) => {
		let instant = new Date('2025-01-02T03:04:05.001Z')
		let day = new Date('2025-01-02T00:00:00.000Z')
		let seconds = new Date('2025-01-02T03:04:05.000Z')
		let elapsed = -4_294_967_296
		let typed = [
			new YdbDate(instant),
			new Datetime(instant),
			new Timestamp(instant),
			new Interval(elapsed),
		]
		let native = [day, seconds, instant, elapsed]
		let values =
			mode === 'native'
				? native
				: mode === 'decoded'
					? typed.map((v) => fromYdb(v.encode(), v.type.encode()))
					: typed
		let db = createDatabase({ execute: async () => ({ rows: [values] }) })
		let [row] = await db
			.select({
				day: table.day,
				at: table.at,
				created: table.created,
				elapsed: table.elapsed,
			})
			.from(table)
		expect(row).toEqual({ day, at: seconds, created: instant, elapsed })
	}
)

test('preserves native Date identity and nullable result fields', async () => {
	let day = new Date('2025-01-02T00:00:00Z')
	let stamp = runInNewContext("new Date('2025-01-02T03:04:05.001Z')") as Date
	let db = createDatabase({
		execute: async () => ({ rows: [{ day, created: stamp, elapsed: null }] }),
	})
	let [row] = (await db
		.select({ day: table.day, created: table.created, elapsed: table.elapsed })
		.from(table)) as { day: Date; created: Date; elapsed: number | null }[]
	expect(row!.day).toBe(day)
	expect(row!.created).toBe(stamp)
	expect(row!.elapsed).toBeNull()
})

test('UTC functions project typed values as native Dates', async () => {
	let instant = new Date('2025-01-02T03:04:05.001Z')
	let typed = [new YdbDate(instant), new Datetime(instant), new Timestamp(instant)]
	let db = createDatabase({ execute: async () => ({ rows: [typed] }) })
	let [row] = await db
		.select({ day: currentUtcDate(), at: currentUtcDatetime(), created: currentUtcTimestamp() })
		.execute()
	expect(row).toEqual({
		day: new Date('2025-01-02T00:00:00Z'),
		at: new Date('2025-01-02T03:04:05Z'),
		created: instant,
	})
})

test('projects date and interval wrappers created by a separate SDK copy', async () => {
	vi.resetModules()
	let foreign = await import('@ydbjs/value/primitive')
	let instant = new Date('2025-01-02T03:04:05.001Z')
	let stamp = new foreign.Timestamp(instant)
	expect(stamp).not.toBeInstanceOf(Timestamp)
	let amount = '123456789012345678901.123'
	let long = -9_007_199_254_740_993n
	let db = createDatabase({
		execute: async () => ({
			rows: [
				[
					stamp,
					new foreign.Interval(-71),
					new foreign.DyNumber(amount),
					new foreign.Interval64(long),
				],
			],
		}),
	})
	let [row] = await db
		.select({
			created: table.created,
			elapsed: table.elapsed,
			amount: table.amount,
			long: table.long,
		})
		.from(table)
	expect(row).toEqual({ created: instant, elapsed: -71, amount, long })
})

test('findFirst decodes result fields and applies the original extra decoder once', async () => {
	let stamp = new Date('2025-01-02T03:04:05.001Z')
	let decode = vi.fn((value: string) => value.toUpperCase())
	let db = createDatabase(
		{
			execute: async () => ({
				rows: [
					{
						__ydb_c0: new Timestamp(stamp),
						__ydb_c1: null,
						__ydb_e0: 'credit',
					},
				],
			}),
		},
		{ schema: { ledger: table } }
	)
	let row = await db.query.ledger.findFirst({
		columns: { created: true, elapsed: true },
		extras: { label: sql<string>`'credit'`.mapWith(decode).as('kind') },
	})
	expect(row).toEqual({ created: stamp, elapsed: null, label: 'CREDIT' })
	expect(decode).toHaveBeenCalledTimes(1)
})

test('joins wrapped and projected timestamp keys at microsecond precision', async () => {
	let accounts = ydbTable('accounts', { key: timestamp64().notNull(), name: text().notNull() })
	let payments = ydbTable('payments', { id: integer().notNull(), key: timestamp64().notNull() })
	let keys = [new Timestamp64(-1002n), new Timestamp64(-1001n)]
	let db = createDatabase(
		{
			execute: async (query, params) => {
				if (query.includes('from `accounts`'))
					return {
						rows: keys.map((key, index) => ({
							__ydb_c0: String(index),
							__ydb_h0: key,
						})),
					}
				expect(params.map((value) => (value as Timestamp64).value)).toEqual([
					-1002n,
					-1001n,
				])
				return {
					rows: keys.map((key, index) => ({ __ydb_c0: index, __ydb_h0: toJs(key) })),
				}
			},
		},
		{
			schema: {
				accounts,
				payments,
				accountRelations: relations(accounts, ({ many }) => ({ payments: many(payments) })),
				paymentRelations: relations(payments, ({ one }) => ({
					account: one(accounts, {
						fields: [payments.key],
						references: [accounts.key],
					}),
				})),
			},
		}
	)
	await expect(
		db.query.accounts.findMany({
			columns: { name: true },
			with: { payments: { columns: { id: true } } },
		})
	).resolves.toEqual([
		{ name: '0', payments: [{ id: 0 }] },
		{ name: '1', payments: [{ id: 1 }] },
	])
})
