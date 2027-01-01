import { Uint64 } from '@ydbjs/value/primitive'
import { expect, test } from 'vitest'
import { uint64, ydbTable } from './core.ts'

test('$type keeps the configured wire codec and its range checks', () => {
	let table = ydbTable('accounts', {
		id: uint64({ mode: 'string' }).$type<`${bigint}`>().primaryKey(),
	})
	expect(table.id.getSQLType()).toBe('Uint64')
	expect(table.id.mapToDriverValue('18446744073709551615')).toBeInstanceOf(Uint64)
	expect(() => table.id.mapToDriverValue('-1')).toThrow(RangeError)
})
