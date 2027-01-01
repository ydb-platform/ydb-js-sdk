import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('INSERT and UPDATE respect explicit values, client generators and literal defaults', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let sequence = 0
	let revision = 0
	let items = ydbTable('hooks_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32()
			.primaryKey()
			.$defaultFn(() => ++sequence),
		name: text()
			.notNull()
			.$defaultFn(() => 'created')
			.$onUpdate(() => sql`'changed'u`),
		revision: int32()
			.notNull()
			.$onUpdate(() => ++revision),
		score: int32()
			.$onUpdateFn(() => 17)
			.default(0),
		flag: text()
			.default('')
			.$onUpdate(() => 'updated'),
	})
	await db.execute(createTable(items), { signal })
	try {
		expect(() => db.insert(items).values([{}, { score: null }])).toThrow(/same columns/u)
		expect(sequence).toBe(0)
		let initial = await db
			.insert(items)
			.values([{}, { name: 'explicit' }])
			.returning()
			.execute({ signal })
		expect(initial).toEqual(
			expect.arrayContaining([
				{ id: 1, name: 'created', revision: 1, score: 0, flag: '' },
				{ id: 2, name: 'explicit', revision: 2, score: 0, flag: '' },
			])
		)
		let updated = await db
			.update(items)
			.set({ score: undefined, flag: null })
			.where(sql`true`)
			.returning()
			.execute({ signal })
		expect(updated).toHaveLength(2)
		for (let row of updated)
			expect(row).toMatchObject({ name: 'changed', revision: 3, score: 17, flag: null })
		let touched = await db
			.update(items)
			.set({})
			.where(eq(items.id, 2))
			.returning()
			.execute({ signal })
		expect(touched).toEqual([
			{ id: 2, name: 'changed', revision: 4, score: 17, flag: 'updated' },
		])
		expect(sequence).toBe(2)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})
