import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import {
	aggregateList,
	aggregateListDistinct,
	boolean,
	countIf,
	decimal,
	int32,
	maxBy,
	minBy,
	percentile,
	sumIf,
	text,
	top,
	ydbTable,
} from './core.ts'
import { decoder } from './sources.ts'

let items = ydbTable('items', {
	id: int32().primaryKey(),
	label: text(),
	active: boolean(),
	amount: decimal({ precision: 20, scale: 0, mode: 'bigint' }),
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

test('list aggregates reject empty projections, aliases and unbounded sentinel limits', () => {
	expect(() => aggregateList({})).toThrow(/at least one/u)
	expect(() => aggregateListDistinct({ label: items.label.as('title') })).toThrow(/alias/u)
	for (let limit of [0, -1, 0.1, NaN, 2 ** 32]) {
		expect(() => aggregateList(items.id, limit)).toThrow(RangeError)
	}
	// @ts-expect-error Raw field names are not expressions.
	expect(() => aggregateList({ id: 'id' })).toThrow(/expression/u)
	// @ts-expect-error Filtering needs an explicit predicate.
	expect(() => aggregateList(items.id).filter()).toThrow(/expression/u)
})

test('ordered aggregates require valid bounds and unaliased expressions', () => {
	for (let fraction of [-1, 1.01, Infinity, NaN]) {
		expect(() => percentile(items.id, fraction)).toThrow(RangeError)
	}
	// @ts-expect-error YDB rejects Decimal inputs to PERCENTILE.
	expect(() => percentile(items.amount, 0.5)).toThrow(/Decimal/u)
	expect(() => top(items.id, 0)).toThrow(RangeError)
	expect(() => maxBy(items.label, items.id.as('key'))).toThrow(/alias/u)
	expect(() => minBy(items.label.as('value'), items.id)).toThrow(/alias/u)
})
