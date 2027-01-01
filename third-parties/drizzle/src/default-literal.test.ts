import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'

import {
	createTable,
	decimal,
	double,
	int8,
	json,
	text,
	tzDate,
	uint64,
	uuid,
	ydbTable,
} from './core.ts'
import { compile } from './dialect.ts'

test('DEFAULT preserves the migration as a single parameter-free statement', () => {
	let table = ydbTable('items', {
		id: uint64().primaryKey(),
		label: text().default('one\n"two" \\ --> statement-breakpoint\0'),
	})
	let statement = compile(createTable(table))
	expect(statement.params).toEqual([])
	expect(statement.sql).not.toContain('--> statement-breakpoint')
	expect(statement.sql).not.toMatch(/[\n\0]/u)
})

test('DEFAULT uses the same range and precision checks as bound values', () => {
	let id = uint64().primaryKey()
	expect(() => createTable(ydbTable('items', { id, n: int8().default(128) }))).toThrow(RangeError)
	expect(() => createTable(ydbTable('items', { id, key: uuid().default('bad uuid') }))).toThrow(
		/UUID/u
	)
	expect(() =>
		createTable(
			ydbTable('items', {
				id,
				price: decimal({ precision: 10, scale: 2 }).default('0.009'),
			})
		)
	).toThrow(/rounding/u)
	expect(() => createTable(ydbTable('items', { id, n: json().default(NaN) }))).toThrow(RangeError)
	expect(() => createTable(ydbTable('items', { id, n: double().default(Infinity) }))).toThrow(
		RangeError
	)
})

test('DEFAULT refuses SQL wrappers, invalid Unicode and unsupported time zone literals', () => {
	let id = uint64().primaryKey()
	expect(() =>
		createTable(
			ydbTable('items', {
				id,
				data: json<unknown>().default(sql`CurrentUtcTimestamp()`),
			})
		)
	).toThrow(TypeError)
	expect(() => createTable(ydbTable('items', { id, bad: text().default('\ud800') }))).toThrow(
		TypeError
	)
	expect(() =>
		createTable(ydbTable('items', { id, local: tzDate().default('2026-01-02,UTC') }))
	).toThrow(/DEFAULT/u)
})
