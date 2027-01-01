import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { boolean, createTable, int32, text, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB fills omitted values only for new rows and accepts explicit nullable values', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let people = ydbTable('default_people_' + crypto.randomUUID().replaceAll('-', ''), {
		id: int32().primaryKey().default(42),
		nick: text('display_name').default('guest'),
		active: boolean().notNull().default(false),
	})
	await db.execute(createTable(people), { signal })
	try {
		let generated = await db.insert(people).values({}).returning().execute({ signal })
		expect(generated).toEqual([{ id: 42, nick: 'guest', active: false }])
		await db.insert(people).values({ id: 1, nick: 'Ada', active: true }).execute({ signal })
		await db
			.upsert(people)
			.values([{ id: 1 }, { id: 2, nick: undefined }])
			.execute({ signal })
		await db.upsert(people).values({ id: 3, nick: null }).execute({ signal })
		expect(await db.select().from(people).orderBy(people.id).execute({ signal })).toEqual([
			{ id: 1, nick: 'Ada', active: true },
			{ id: 2, nick: 'guest', active: false },
			{ id: 3, nick: null, active: false },
			...generated,
		])
		expect(() => db.upsert(people).values({ nick: 'changed' })).toThrow(/id/u)
		expect(() => db.insert(people).values([{ id: 4 }, { id: 5, active: true }])).toThrow(
			/same columns/u
		)
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${people}`, { timeout: 5000 })
	}
})
