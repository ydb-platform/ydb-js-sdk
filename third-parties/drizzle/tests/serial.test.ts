import { eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	bigserial,
	createTable,
	int32,
	primaryKey,
	serial,
	smallserial,
	text,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB generates each serial in a default-only batch and returns it in the write', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let docs = ydbTable('drizzle_serial_' + crypto.randomUUID().replaceAll('-', ''), {
		id: bigserial('doc_id').primaryKey(),
		line: smallserial(),
		counter: serial(),
		status: text().notNull().default('open'),
	})
	await db.execute(createTable(docs), { signal })
	try {
		let generated = await db.insert(docs).values([{}, {}]).returning().execute({ signal })
		expect(generated).toHaveLength(2)
		for (let key of ['id', 'line', 'counter'] as const) {
			expect(new Set(generated.map((item) => item[key])).size).toBe(2)
		}
		expect(generated[0]).toMatchObject({
			id: expect.any(BigInt),
			line: expect.any(Number),
			counter: expect.any(Number),
			status: 'open',
		})
		expect(await db.select().from(docs).execute({ signal })).toEqual(
			expect.arrayContaining(generated)
		)
		let id = -42n
		let [explicit] = await db
			.insert(docs)
			.values({ id, status: 'imported' })
			.returning()
			.execute({ signal })
		expect(explicit).toMatchObject({ id, status: 'imported' })
		expect(await db.select().from(docs).where(eq(docs.id, id)).execute({ signal })).toEqual([
			explicit,
		])
		expect(() => db.upsert(docs).values({ status: 'unknown' })).toThrow(/id/u)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})

test('a serial in a composite key does not relax other required columns', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let events = ydbTable(
		'drizzle_events_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: serial(),
			tenant: int32().notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	await db.execute(createTable(events), { signal })
	try {
		expect(() => db.insert(events).values({})).toThrow(/tenant/u)
		let rows = await db
			.insert(events)
			.values([{ tenant: 1 }, { tenant: 1 }])
			.returning({ key: events.id })
			.execute({ signal })
		expect(rows).toHaveLength(2)
		expect(rows[0]!.key).not.toBe(rows[1]!.key)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${events}`, { timeout: 5000 })
	}
})
