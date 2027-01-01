import { desc, eq, gt, isNotNull, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	aggregateList,
	aggregateListDistinct,
	boolean,
	countIf,
	createTable,
	customType,
	decimal,
	int32,
	maxBy,
	minBy,
	percentile,
	sumIf,
	text,
	top,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('conditional totals preserve widened sums and skip false and NULL predicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let orders = ydbTable('orders_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		store: text().notNull(),
		paid: boolean(),
		units: int32(),
		amount: decimal({ precision: 22, scale: 2 }),
	})
	let fields = {
		n: countIf(orders.paid).as('n_paid'),
		units: sumIf(orders.units, orders.paid),
		total: sumIf(orders.amount, eq(orders.paid, true)),
	}

	await db.execute(createTable(orders), { signal })
	try {
		expect(await db.select(fields).from(orders).execute({ signal })).toEqual([
			{ n: 0, units: null, total: null },
		])
		await db
			.insert(orders)
			.values([
				{
					id: 1,
					store: 'a',
					paid: true,
					units: 2_000_000_000,
					amount: '9007199254740993.12',
				},
				{ id: 2, store: 'a', paid: true, units: 2_000_000_000, amount: '0.01' },
				{ id: 3, store: 'a', paid: false, units: 1, amount: '5.00' },
				{ id: 4, store: 'b', paid: null, units: 1, amount: '5.00' },
				{ id: 5, store: 'b', paid: true, units: null, amount: null },
				{ id: 6, store: 'c', paid: false, units: 1, amount: '1.00' },
			])
			.execute({ signal })
		let rows = await db
			.select({ store: orders.store, ...fields })
			.from(orders)
			.groupBy(orders.store)
			.having(({ n }) => gt(n, 0))
			.orderBy(({ n }) => desc(n))
			.execute({ signal })
		expect(rows).toEqual([
			{ store: 'a', n: 2, units: '4000000000', total: '9007199254740993.13' },
			{ store: 'b', n: 1, units: null, total: null },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${orders}`, { timeout: 5000 })
	}
})

test('list aggregates keep nullable fields, decode typed tags and omit unmatched joins', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let customers = ydbTable('customers_' + suffix, { id: int32().primaryKey() })
	let tagName = customType<{ data: { label: string }; driverData: string }>({
		dataType: () => 'Utf8',
		fromDriver: (label) => ({ label }),
		toDriver: ({ label }) => label,
	})
	let tags = ydbTable('tags_' + suffix, {
		rowId: int32().primaryKey(),
		customer: int32().notNull(),
		id: uint64('tag_id', { mode: 'string' }).notNull(),
		name: tagName(),
	})

	await db.execute(createTable(customers), { signal })
	try {
		await db.execute(createTable(tags), { signal })
		await db
			.insert(customers)
			.values([{ id: 1 }, { id: 2 }])
			.execute({ signal })
		let tag = { customer: 1, id: '9007199254740993', name: { label: 'VIP' } }
		await db
			.insert(tags)
			.values([
				{ rowId: 1, ...tag },
				{ rowId: 2, ...tag },
				{ rowId: 3, customer: 1, id: '2', name: null },
			])
			.execute({ signal })

		let grouped = aggregateListDistinct({ id: tags.id, name: tags.name })
		let report = db
			.select({
				id: customers.id,
				names: aggregateList(tags.name),
				sample: aggregateList(tags.id, 1),
				tags: grouped.as('tag_set'),
				optional: aggregateListDistinct({ name: tags.name }).filter(isNotNull(tags.id)),
				other: grouped.filter(eq(tags.id, '2')),
				labels: aggregateListDistinct(
					{
						select: sql`${tags.rowId}`.mapWith(String),
					},
					1
				).filter(eq(tags.id, '2')),
			})
			.from(customers)
			.leftJoin(tags, eq(tags.customer, customers.id))
			.groupBy(customers.id)
			.as('report')

		let [matched, empty] = await db.select().from(report).orderBy(report.id).execute({ signal })
		expect(empty).toEqual({
			id: 2,
			names: [],
			sample: [],
			tags: [],
			optional: [],
			other: [],
			labels: [],
		})
		expect(matched!.optional).toEqual(
			expect.arrayContaining([{ name: null }, { name: tag.name }])
		)
		expect(matched!.names).toEqual([tag.name, tag.name])
		expect(matched!.sample).toHaveLength(1)
		expect([tag.id, '2']).toContain(matched!.sample[0])
		expect(matched!.tags.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
			{ id: '2', name: null },
			{ id: tag.id, name: tag.name },
		])
		expect(matched!.other).toEqual([{ id: '2', name: null }])
		expect(matched!.labels).toEqual([{ select: '3' }])

		let branch = () =>
			db
				.select({
					ids: aggregateList(tags.id),
					data: aggregateList({ id: tags.id, name: tags.name }),
				})
				.from(tags)
				.where(eq(tags.rowId, 1))
		let results = await branch().unionAll(branch()).execute({ signal })
		let row = { ids: [tag.id], data: [{ id: tag.id, name: tag.name }] }
		expect(results).toEqual([row, row])
		let named = (map: (value: unknown) => string) =>
			db
				.select({
					data: aggregateList({ id: tags.id, name: sql`${tags.name}`.mapWith(map) }),
				})
				.from(tags)
		expect(() => named(String).unionAll(named((name) => String(name).trim()))).toThrow(/modes/u)
	} finally {
		await Promise.all(
			[customers, tags].map((table) =>
				db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 })
			)
		)
	}
})

test('ordered aggregates use the value codec, ignore NULL keys and keep top duplicates', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let events = ydbTable('events_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		code: uint64({ mode: 'string' }),
		priority: int32(),
		visible: boolean().notNull(),
	})
	let fields = {
		first: minBy(events.code, events.priority),
		last: maxBy(events.code, events.priority).as('last_code'),
		top: top(events.code, 3),
		p50: percentile(events.priority, 0.5),
	}
	await db.execute(createTable(events), { signal })
	try {
		expect(await db.select(fields).from(events).execute({ signal })).toEqual([
			{ first: null, last: null, top: [], p50: null },
		])
		let high = '9007199254740993'
		await db
			.insert(events)
			.values([
				{ id: 1, code: '10', priority: 1, visible: true },
				{ id: 2, code: null, priority: 2, visible: true },
				{ id: 3, code: high, priority: 3, visible: true },
				{ id: 4, code: high, priority: null, visible: false },
			])
			.execute({ signal })
		let report = db.$with('report').as(db.select(fields).from(events))
		let rows = await db
			.with(report)
			.select()
			.from(report)
			.where(eq(report.last, high))
			.execute({ signal })
		expect(rows).toEqual([{ first: '10', last: high, top: [high, high, '10'], p50: 2 }])

		let source = db.select().from(events).as('ev')
		let subset = await db
			.select({
				first: minBy(source.code, source.priority),
				last: maxBy(source.code, source.priority),
				amount: sumIf(source.id, source.visible),
				count: countIf(source.visible),
				low: percentile(source.priority, 0),
				high: percentile(source.priority, 1),
			})
			.from(source)
			.where(gt(source.id, 1))
			.execute({ signal })
		expect(subset).toEqual([
			{ first: null, last: high, amount: '5', count: 2, low: 2, high: 3 },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${events}`, { timeout: 5000 })
	}
})
