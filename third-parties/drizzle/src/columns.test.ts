import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { decimal, int8, json, jsonDocument, uint16, uuid, ydbTable } from './core.ts'
import { compile } from './dialect.ts'

test('decimal bindings preserve exact values and refuse implicit rounding', () => {
	let prices = ydbTable('prices', { cost: decimal({ precision: 22, scale: 9 }) })
	expect(prices.cost.getSQLType()).toBe('Decimal(22,9)')
	expect(() => decimal({ precision: 4, scale: 5 })).toThrow(/scale/u)
	expect(() => compile(eq(prices.cost, '1.0000000001'))).toThrow(/rounding/u)
	expect(() => compile(sql`SELECT ${sql.param(1.1, prices.cost)}`)).toThrow(/decimal string/u)
})

test('invalid UUID and narrow integer values fail at the binding boundary', () => {
	let rows = ydbTable('rows', { id: uuid(), delta: int8(), rank: uint16() })
	expect(() => compile(eq(rows.id, 'not-a-uuid'))).toThrow(/UUID/u)
	expect(() => compile(eq(rows.delta, 128))).toThrow(RangeError)
	expect(() => compile(eq(rows.rank, -1))).toThrow(RangeError)
})

test('a JS string is a JSON string, even when it looks like an object', () => {
	let rows = ydbTable('rows', { data: json() })
	let value = '{"id":1}'
	expect(rows.data.mapToDriverValue(value).value).toBe(JSON.stringify(value))
})

test('JSON columns reject numbers that would become a top-level JSON null', () => {
	let items = ydbTable('items', {
		body: json().notNull(),
		doc: jsonDocument().notNull(),
		details: json<{ values: (number | null)[] }>(),
	})
	for (let input of [NaN, Infinity, -Infinity]) {
		expect(() => compile(sql`SELECT ${sql.param(input, items.body)}`)).toThrow(/finite/u)
		expect(() => compile(sql`SELECT ${sql.param(input, items.doc)}`)).toThrow(/finite/u)
	}
	let value = { values: [0, null, 2] }
	expect(items.details.mapToDriverValue(value).value).toBe(JSON.stringify(value))
	expect(compile(sql`SELECT ${sql.param(null, items.details)}`).sql).toBe('SELECT null')
})
