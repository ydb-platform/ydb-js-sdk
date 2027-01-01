import { desc, eq, gt, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	aggregateList,
	aggregateListDistinct,
	createTable,
	int32,
	uint64,
	union,
	unionAll,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB unions align aliases, preserve codecs and separate branch and outer pagination', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let data = ydbTable('sets_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		owner: uint64('owner_id', { mode: 'string' }).notNull(),
	})
	await db.execute(createTable(data), { signal })
	try {
		let owner = '18446744073709551615'
		await db
			.insert(data)
			.values([
				{ id: 1, owner },
				{ id: 2, owner },
				{ id: 3, owner: '2' },
			])
			.execute({ signal })
		let first = () =>
			db.select({ owner: data.owner, key: data.id }).from(data).orderBy(data.id).limit(2)
		let second = () =>
			db
				.select({ owner: data.owner.as('key'), key: data.id.as('owner') })
				.from(data)
				.where(gt(data.id, 1))
		let all = first().unionAll(second()).orderBy(desc(data.id)).limit(3).offset(1)
		expect(all.toSQL()).toEqual(all.toSQL())
		expect(await all.execute({ signal })).toEqual([
			{ owner, key: 2 },
			{ owner, key: 2 },
			{ owner, key: 1 },
		])
		let grouped = union(first(), second(), first()).orderBy(({ key }) => key)
		expect(await grouped.execute({ signal })).toEqual([
			{ owner, key: 1 },
			{ owner, key: 2 },
			{ owner: '2', key: 3 },
		])
		let subset = unionAll(first(), second()).as('subset')
		expect(
			await db
				.select()
				.from(subset)
				.where(eq(subset.owner, owner))
				.orderBy(subset.key)
				.execute({ signal })
		).toEqual([
			{ owner, key: 1 },
			{ owner, key: 2 },
			{ owner, key: 2 },
		])
		let cte = db.$with('recent').as(second())
		let unique = db.with(cte).select().from(cte).union(first()).orderBy(cte.key)
		expect(await unique.execute({ signal })).toEqual([
			{ owner, key: 1 },
			{ owner, key: 2 },
			{ owner: '2', key: 3 },
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${data}`, { timeout: 5000 })
	}
})

test('incompatible projections fail before either branch executes', async () => {
	await using db = drizzle(inject('connectionString'))
	let data = ydbTable('data', {
		id: int32().primaryKey(),
		amount: uint64(),
		other: uint64({ mode: 'string' }),
	})
	let base = () => db.select({ id: data.id, amount: data.amount }).from(data)
	expect(() => base().union(db.select({ amount: data.amount, id: data.id }).from(data))).toThrow(
		/same order/u
	)
	// @ts-expect-error JavaScript callers can supply a mismatched column mode.
	expect(() => base().union(db.select({ id: data.id, amount: data.other }).from(data))).toThrow(
		/modes/u
	)
	// @ts-expect-error JavaScript callers can omit result keys.
	expect(() => base().union(db.select({ id: data.id }).from(data))).toThrow(/number of fields/u)
	let mapped = (transform: (n: unknown) => number) =>
		db.select({ n: sql`1`.mapWith(transform) }).from(data)
	expect(() => mapped(Number).union(mapped((n) => Number(n) + 1))).toThrow(/modes/u)
	// @ts-expect-error Filtering the combined result requires a subquery.
	expect(() => base().union(base()).where(eq(data.id, 1))).toThrow(/before UNION/u)
})

test('ordering follows the requested result key even with shadowed or repeated input columns', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let data = ydbTable('order_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
		amount: int32().notNull(),
	})
	await db.execute(createTable(data), { signal })
	try {
		await db
			.insert(data)
			.values([
				{ id: 1, amount: 30 },
				{ id: 2, amount: 10 },
				{ id: 3, amount: 0 },
			])
			.execute({ signal })
		let projected = await db
			.select({ first: data.id, second: data.amount.as('id') })
			.from(data)
			.orderBy(({ first }) => desc(first))
			.limit(1)
			.execute({ signal })
		expect(projected).toEqual([{ first: 3, second: 0 }])
		let repeated = db.select({ a: data.id, b: data.id }).from(data).where(eq(data.id, 1))
		let separate = db.select({ a: data.id, b: data.amount }).from(data).where(gt(data.id, 1))
		let top = await repeated
			.unionAll(separate)
			.orderBy(({ a }) => desc(a))
			.limit(1)
			.execute({ signal })
		expect(top).toEqual([{ a: 3, b: 0 }])
		let filtered = await db
			.select({ ok: eq(data.id, 1).as('eligible') })
			.from(data)
			.where(({ ok }) => ok)
			.execute({ signal })
		expect(filtered).toEqual([{ ok: true }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${data}`, { timeout: 5000 })
	}
})

test('UNION checks the original list item decoders across subqueries', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('mapped_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey(),
	})

	class Prefix {
		#prefix: string

		constructor(prefix: string) {
			this.#prefix = prefix
		}

		mapFromDriverValue(value: unknown) {
			return this.#prefix + value
		}
	}

	function branch(map: Prefix | ((value: unknown) => string)) {
		let source = db
			.select({ id: sql`${items.id}`.mapWith(map).as('mapped_id') })
			.from(items)
			.as('s')
		return db.select({ ids: aggregateList(source.id) }).from(source)
	}

	await db.execute(createTable(items), { signal })
	try {
		await db.insert(items).values({ id: 1 }).execute({ signal })
		let left = (id: unknown) => 'left:' + id
		let right = (id: unknown) => 'right:' + id
		let row = { ids: ['right:1'] }
		expect(await branch(right).execute({ signal })).toEqual([row])
		expect(() => branch(left).unionAll(branch(right))).toThrow(/modes/u)
		expect(await branch(right).unionAll(branch(right)).execute({ signal })).toEqual([row, row])

		let shared = new Prefix('right:')
		expect(() => branch(shared).union(branch(new Prefix('left:')))).toThrow(/modes/u)
		expect(await branch(shared).unionAll(branch(shared)).execute({ signal })).toEqual([
			row,
			row,
		])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${items}`, { timeout: 5000 })
	}
})

test('UNION checks struct members and list results projected through a CTE', async () => {
	await using db = drizzle(inject('connectionString'))
	let items = ydbTable('items', { id: int32().primaryKey() })

	function fields(name: string, map: (id: unknown) => string) {
		let id = sql`${items.id}`.mapWith(map)
		let source = db
			.select({ id, ids: aggregateList(id) })
			.from(items)
			.as('s')
		return db.$with(name).as(db.select().from(source))
	}

	let left = fields('l', String)
	let right = fields('r', (id) => 'other:' + id)

	let structs = (s: typeof left | typeof right) =>
		db
			.with(s)
			.select({ rows: aggregateListDistinct({ id: s.id }) })
			.from(s)
	expect(() => structs(left).union(structs(right))).toThrow(/modes/u)

	let lists = (s: typeof left | typeof right) => db.with(s).select({ ids: s.ids }).from(s)
	expect(() => lists(left).unionAll(lists(right))).toThrow(/modes/u)
})
