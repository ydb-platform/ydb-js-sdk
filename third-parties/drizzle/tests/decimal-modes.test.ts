import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { createTable, decimal, uint32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('zero-scale decimals preserve all 35 digits through defaults, writes and predicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let max = 10n ** 35n - 1n
	let entries = ydbTable('decimal_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint32().primaryKey(),
		units: decimal('unit_count', { precision: 35, scale: 0, mode: 'bigint' })
			.notNull()
			.default(max),
		change: decimal({ precision: 35, scale: 0, mode: 'bigint' }),
		label: decimal({ precision: 35, scale: 0, mode: 'string' }).notNull(),
	})
	await db.execute(createTable(entries), { signal })
	try {
		let row = { id: 1, units: max, change: null, label: max.toString() }
		await db.insert(entries).values({ id: 1, label: row.label }).execute({ signal })
		expect(
			await db.select().from(entries).where(eq(entries.units, max)).execute({ signal })
		).toEqual([row])
		let updated = await db
			.update(entries)
			.set({ units: -max, change: max - 1n })
			.where(eq(entries.id, 1))
			.returning()
			.execute({ signal })
		expect(updated).toEqual([{ ...row, units: -max, change: max - 1n }])
		expect(await db.execute(sql`SELECT unit_count FROM ${entries}`, { signal })).toEqual([
			{ unit_count: (-max).toString() },
		])
		await db.execute(
			sql`UPDATE ${entries} SET unit_count = Decimal("inf", 35, 0) WHERE id = 1u`,
			{ signal }
		)
		await expect(db.select().from(entries).execute({ signal })).rejects.toThrow(
			/finite integer/u
		)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${entries}`, { timeout: 5000 })
	}
})

test('decimal bigint mode rejects fractions, imprecise inputs and reserved wire values', () => {
	// @ts-expect-error A JavaScript caller may specify fractional scale.
	expect(() => decimal({ precision: 22, scale: 1, mode: 'bigint' })).toThrow(/scale/u)
	// @ts-expect-error The JavaScript API must not silently fall back to string mode.
	expect(() => decimal({ precision: 22, scale: 0, mode: 'number' })).toThrow(/mode/u)
	let items = ydbTable('items', {
		key: uint32().primaryKey(),
		count: decimal({ precision: 35, scale: 0, mode: 'bigint' }),
	})
	expect(() => items.count.mapToDriverValue(1)).toThrow(TypeError)
	expect(() => items.count.mapToDriverValue('1')).toThrow(TypeError)
	for (let input of [10n ** 35n, -(10n ** 35n), 10n ** 35n + 1n]) {
		expect(() => items.count.mapToDriverValue(input)).toThrow(RangeError)
	}
	let invalid = ydbTable('items', {
		key: uint32().primaryKey(),
		count: decimal({ precision: 3, scale: 0, mode: 'bigint' }).default(1000n),
	})
	expect(() => createTable(invalid)).toThrow(RangeError)
})
