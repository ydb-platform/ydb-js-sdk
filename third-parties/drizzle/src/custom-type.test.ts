import { Uint32 } from '@ydbjs/value/primitive'
import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'

import { createTable, customType, int32, ydbTable } from './core.ts'
import { compile } from './dialect.ts'

test('customType accepts only supported storage types, including validated decimal parameters', () => {
	for (let type of [
		'constructor',
		'Utf8 NOT NULL',
		'Utf8, extra Uint64',
		'Decimal(8,2) DEFAULT 1',
		'Decimal(3,8)',
	]) {
		let invalid = customType<{ data: string }>({ dataType: () => type as never })
		expect(() => invalid()).toThrow(Error)
	}
	let exact = customType<{ data: string; config: { scale: number }; configRequired: true }>({
		dataType: ({ scale }) => `Decimal(20,${scale})`,
	})
	let accounts = ydbTable('accounts', {
		id: int32().primaryKey(),
		amount: exact('amount_paid', { scale: 2 }),
	})
	expect(compile(createTable(accounts)).sql).toContain('`amount_paid` Decimal(20,2)')
})

test('custom column parameters use the underlying YDB codec and range checks', () => {
	let ordinal = customType<{ data: { index: number }; driverData: number }>({
		dataType: () => 'Uint32',
		toDriver: ({ index }) => index,
		fromDriver: (index) => ({ index }),
	})
	let entries = ydbTable('entries', { position: ordinal() })
	let result = compile(eq(entries.position, { index: 42 }))
	expect(result.params[0]).toBeInstanceOf(Uint32)
	expect(result.params[0]).toHaveProperty('value', 42)
	expect(() => compile(eq(entries.position, { index: -1 }))).toThrow(RangeError)
})

test('custom codecs cannot inject SQL in a parameter or a literal default', () => {
	let bad = customType<{ data: string }>({
		dataType: () => 'Utf8',
		toDriver: () => sql.raw('expression') as never,
	})
	let entries = ydbTable('entries', { id: int32().primaryKey(), item: bad().default('a') })
	expect(() => compile(eq(entries.item, 'b'))).toThrow(/data value/u)
	expect(() => createTable(entries)).toThrow(/data value/u)
})

test('custom defaults reject a non-finite value produced by a codec', () => {
	let amount = customType<{ data: string; driverData: number }>({
		dataType: () => 'Double',
		toDriver: Number,
		fromDriver: String,
	})
	let entries = ydbTable('entries', {
		id: int32().primaryKey(),
		amount: amount().default('Infinity'),
	})
	expect(() => createTable(entries)).toThrow(/finite/u)
})

test('custom codecs and their configuration must be synchronous and well formed', () => {
	let invalid = customType<{ data: string }>({
		dataType: () => 'Utf8',
		fromDriver: () => Promise.resolve('x') as never,
	})
	let docs = ydbTable('docs', { label: invalid() })
	expect(() => docs.label.mapFromDriverValue('test')).toThrow(/synchronous/u)
	expect(() => invalid(null as never)).toThrow(/configuration/u)
	expect(() => customType({ dataType: 42 as never })).toThrow(/functions/u)
})
