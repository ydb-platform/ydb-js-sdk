import { expect, test } from 'vitest'
import { drizzle } from '../../index.ts'
import { dyNumber, ydbTable } from '../../schema.ts'

test('DyNumber preserves exact text returned by either a typed or a plain remote executor', async () => {
	let table = ydbTable('amounts', { value: dyNumber() })
	let text = '123456789012345678901234567890.12345678'
	let encoded = table.value.mapToDriverValue(text)
	expect(table.value.mapFromDriverValue(encoded)).toBe(text)
	let db = drizzle(async () => ({ rows: [[text]] }))
	let [row] = await db.select({ value: table.value }).from(table)
	expect(row).toEqual({ value: text })
})
