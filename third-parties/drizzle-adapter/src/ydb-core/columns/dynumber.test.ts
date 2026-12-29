import { expect, test, vi } from 'vitest'
import { Type_PrimitiveTypeId } from '@ydbjs/api/value'
import { Primitive, PrimitiveType } from '@ydbjs/value/primitive'
import { dyNumber, ydbTable } from '../../schema.ts'
import { createDatabase } from '../../ydb/createDrizzle.ts'

test('DyNumber columns preserve text from SDK values and native strings', () => {
	let table = ydbTable('dynumber_codec', { value: dyNumber() })
	let text = '123456789012345678901234567890.12345678'
	let value = new Primitive(
		{ value: { case: 'textValue', value: text } },
		new PrimitiveType(Type_PrimitiveTypeId.DYNUMBER)
	)

	expect(table.value.mapFromDriverValue(value)).toBe(text)
	expect(table.value.mapFromDriverValue(text)).toBe(text)
})

test('DyNumber preserves exact text returned by either a typed value or a string', async () => {
	let table = ydbTable('amounts', { value: dyNumber() })
	let text = '123456789012345678901234567890.12345678'
	let encoded = table.value.mapToDriverValue(text)
	expect(table.value.mapFromDriverValue(encoded)).toBe(text)
	let db = createDatabase({ execute: async () => ({ rows: [[text]] }) })
	let [row] = await db.select({ value: table.value }).from(table)
	expect(row).toEqual({ value: text })
})

test('projects DyNumber wrappers returned by a separate SDK copy', async () => {
	vi.resetModules()
	let foreign = await import('@ydbjs/value/primitive')
	let text = '123456789012345678901234567890.12345678'
	let amount = new foreign.Primitive(
		{ value: { case: 'textValue', value: text } },
		new foreign.PrimitiveType(Type_PrimitiveTypeId.DYNUMBER)
	)
	expect(amount).not.toBeInstanceOf(Primitive)
	let table = ydbTable('amounts', { value: dyNumber() })
	let db = createDatabase({ execute: async () => ({ rows: [[amount]] }) })
	let [row] = await db.select({ value: table.value }).from(table)
	expect(row).toEqual({ value: text })
})
