import { Driver } from '@ydbjs/core'
import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { drizzle, YdbDriver } from '../src/index.ts'
import { dyNumber, integer, text, ydbTable } from '../src/schema.ts'

test('returns exact DyNumber text and ordinary JavaScript objects through native Drizzle', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	let adapter = new YdbDriver(driver)
	await using client = adapter.client
	void client
	let db = drizzle(adapter)
	let table = ydbTable('drizzle_values_' + crypto.randomUUID().replaceAll('-', ''), {
		id: integer('id').primaryKey(),
		amount: dyNumber('amount').notNull(),
		label: text('toString').notNull(),
	})
	try {
		await db.execute(
			sql`CREATE TABLE ${table} (id Int32 NOT NULL, amount DyNumber NOT NULL, ${sql.identifier('toString')} Utf8 NOT NULL, PRIMARY KEY (id))`
		)
		await db
			.insert(table)
			.values({ id: 1, amount: '123456789012345678901234567890.12345678', label: 'ledger' })
		let [row] = await db
			.select({ amount: table.amount, book: { title: table.label } })
			.from(table)
		expect(row).toEqual({
			amount: '.12345678901234567890123456789012345678e30',
			book: { title: 'ledger' },
		})
		expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
		expect(Object.getPrototypeOf(Object.getOwnPropertyDescriptor(row, 'book')!.value)).toBe(
			Object.prototype
		)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${table}`)
	}
})

test('round-trips an inline apostrophe and a backslash in a YQL identifier and literal', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	let adapter = new YdbDriver(driver)
	await using client = adapter.client
	void client
	let db = drizzle(adapter)
	let label = String.raw`ledger\notes`
	let value = String.raw`O'Brien\notes`
	let rows = await db.execute(
		sql`SELECT CAST(${value} AS Utf8) AS ${sql.identifier(label)}`.inlineParams()
	)
	expect(rows).toEqual([{ [label]: value }])
})
