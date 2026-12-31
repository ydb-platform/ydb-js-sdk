import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { boolean, countIf, int32, sumIf, text, ydbTable } from './core.ts'
import { decoder } from './sources.ts'

let items = ydbTable('items', {
	id: int32().primaryKey(),
	label: text(),
	active: boolean(),
})

test('conditional aggregates reject ambiguous aliases and invalid arguments before execution', () => {
	expect(() => countIf(eq(items.id.as('other'), 2))).toThrow(/alias/u)
	expect(() => sumIf(items.id.as('other'), items.active)).toThrow(/alias/u)
	// @ts-expect-error A JavaScript caller may supply a raw predicate.
	expect(() => countIf('true')).toThrow(/expression/u)
	// @ts-expect-error Text columns cannot be summed.
	expect(() => sumIf(items.label, items.active)).toThrow(/numeric/u)
})

test('countIf rejects values outside the safe integer range', () => {
	expect(() => decoder(countIf(items.active)).mapFromDriverValue(9007199254740993n)).toThrow(
		/safe integer/u
	)
})
