import { eq, gt, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { alias, createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('$count returns numbers for standalone, scalar and transactional reads', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('dx_count_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
	})
	await db.execute(createTable(items), { signal })
	try {
		let count = db.$count(items)
		expect(await count.execute({ signal })).toBe(0)
		await db.transaction(
			async (tx) => {
				await tx.insert(items).values([{ id: 1 }, { id: 2 }, { id: 3 }])
				expect(await tx.$count(items, gt(items.id, 1))).toBe(2)
			},
			{ signal }
		)
		expect(await count.execute({ signal })).toBe(3)
		let filtered = alias(items, 'filtered')
		let [result] = await db
			.select({ id: items.id, total: db.$count(filtered, gt(filtered.id, 1)) })
			.from(items)
			.where(eq(items.id, 1))
			.execute({ signal })
		expect(result).toEqual({ id: 1, total: 2 })
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
