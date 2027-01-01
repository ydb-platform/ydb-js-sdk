import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, json, uint64, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('$type preserves JSON and non-default numeric modes across mutations and predicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let accounts = ydbTable('type_' + crypto.randomUUID().replaceAll('-', ''), {
		id: uint64({ mode: 'string' }).primaryKey().$type<`${bigint}`>(),
		data: json()
			.$type<{ active: boolean }>()
			.notNull()
			.$defaultFn(() => ({ active: true })),
	})
	await db.execute(createTable(accounts), { signal })
	try {
		let id = '18446744073709551615' as const
		await db.insert(accounts).values({ id }).execute({ signal })
		expect(
			await db.select().from(accounts).where(eq(accounts.id, id)).execute({ signal })
		).toEqual([{ id, data: { active: true } }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${accounts}`, { timeout: 5000 })
	}
})
