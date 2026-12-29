import { expect, test } from 'vitest'
import { createDatabase } from '../ydb/createDrizzle.ts'

import { text, ydbTable } from '../schema.ts'

let records = ydbTable('records', { title: text('toString') })

test('maps an alias through a result object without selecting an inherited Object method', async () => {
	let db = createDatabase({ execute: async () => ({ rows: [{ returned: 'name' }] }) })
	let [row] = await db.select({ group: { title: records.title } }).from(records)
	expect(row).toEqual({ group: { title: 'name' } })
	expect(Object.getPrototypeOf(row)).toBeNull()
	expect(Object.getPrototypeOf(Object.getOwnPropertyDescriptor(row, 'group')!.value)).toBeNull()
})

test('uses only own columns of a result row and ignores its prototype', async () => {
	let result = Object.assign(Object.create({ toString: 'inherited column' }), {
		returned: 'fallback',
	})
	let db = createDatabase({ execute: async () => ({ rows: [result] }) })
	let [row] = await db.select({ title: records.title }).from(records)
	expect(row).toEqual({ title: 'fallback' })
})
