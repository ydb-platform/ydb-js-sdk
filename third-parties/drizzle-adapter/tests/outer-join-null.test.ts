import { Driver } from '@ydbjs/core'
import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { YdbDriver, drizzle } from '../src/index.ts'
import { integer, text, ydbTable } from '../src/schema.ts'

test('keeps a matched outer-join row whose first selected field is null', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	let adapter = new YdbDriver(driver)
	await using client = adapter.client
	void client
	let db = drizzle(adapter)
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let left = ydbTable('audit_left_' + suffix, { id: integer('id').primaryKey() })
	let right = ydbTable('audit_right_' + suffix, {
		id: integer('id').primaryKey(),
		note: text('note'),
	})
	try {
		await db.execute(sql`CREATE TABLE ${left} (id Int32 NOT NULL, PRIMARY KEY (id))`)
		await db.execute(
			sql`CREATE TABLE ${right} (id Int32 NOT NULL, note Utf8, PRIMARY KEY (id))`
		)
		await db.execute(sql`UPSERT INTO ${left} (id) VALUES (1), (2)`)
		await db.execute(sql`UPSERT INTO ${right} (id) VALUES (1)`)
		let rows = await db
			.select({ id: left.id, child: { note: right.note, id: right.id } })
			.from(left)
			.leftJoin(right, eq(left.id, right.id))
			.orderBy(left.id)
		expect(rows).toEqual([
			{ id: 1, child: { note: null, id: 1 } },
			{ id: 2, child: null },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${right}`)
		await db.execute(sql`DROP TABLE IF EXISTS ${left}`)
	}
})
