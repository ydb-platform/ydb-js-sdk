import { expect, test } from 'vitest'

import { drizzle } from '../index.ts'
import { text, ydbTable } from '../schema.ts'

let records = ydbTable('records', { title: text('toString') })

test('maps an alias through a remote object row without selecting an inherited Object method', async () => {
	let db = drizzle(async () => ({ rows: [{ returned: 'name' }] }))
	let [row] = await db.select({ group: { title: records.title } }).from(records)
	expect(row).toEqual({ group: { title: 'name' } })
	expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
	expect(Object.getPrototypeOf(Object.getOwnPropertyDescriptor(row, 'group')!.value)).toBe(
		Object.prototype
	)
})

test('retains explicit columns on a remote row prototype', async () => {
	let remote = Object.assign(Object.create({ toString: 'inherited column' }), {
		returned: 'fallback',
	})
	let db = drizzle(async () => ({ rows: [remote] }))
	let [row] = await db.select({ title: records.title }).from(records)
	expect(row).toEqual({ title: 'inherited column' })
})
