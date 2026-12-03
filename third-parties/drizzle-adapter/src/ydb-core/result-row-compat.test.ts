import { expect, test } from 'vitest'

import { drizzle } from '../index.ts'
import { text, ydbTable } from '../schema.ts'

let records = ydbTable('records', { title: text('toString') })

test('maps an alias through a remote object row without selecting an inherited Object method', async () => {
	let db = drizzle(async () => ({ rows: [{ returned: 'name' }] }))
	let [row] = await db.select({ group: { title: records.title } }).from(records)
	expect(row).toEqual({ group: { title: 'name' } })
	expect(Object.getPrototypeOf(row)).toBeNull()
	expect(Object.getPrototypeOf(Object.getOwnPropertyDescriptor(row, 'group')!.value)).toBeNull()
})

test('uses only own columns of a remote row and ignores its prototype', async () => {
	let remote = Object.assign(Object.create({ toString: 'inherited column' }), {
		returned: 'fallback',
	})
	let db = drizzle(async () => ({ rows: [remote] }))
	let [row] = await db.select({ title: records.title }).from(records)
	expect(row).toEqual({ title: 'fallback' })
})
