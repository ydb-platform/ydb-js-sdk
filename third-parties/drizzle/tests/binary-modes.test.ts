import { defineRelations, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import { bytes, createTable, int32, ydbTable } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('Buffer mode preserves binary slices and nulls in writes, filters and relational queries', async ({
	signal,
}) => {
	let name = 'blobs_' + crypto.randomUUID().replaceAll('-', '')
	let blobs = ydbTable(name, {
		id: int32().primaryKey(),
		payload: bytes('blob', { mode: 'buffer' }),
	})
	let relations = defineRelations({ blobs })
	await using db = drizzle(inject('connectionString'), { relations })
	await db.execute(createTable(blobs), { signal })
	try {
		let payload = Buffer.from([42, 0, 255, 128, 42]).subarray(1, 4)
		let [row] = await db
			.insert(blobs)
			.values({ id: 1, payload })
			.returning()
			.execute({ signal })
		expect(Buffer.isBuffer(row!.payload)).toBe(true)
		expect(row!.payload!.toString('hex')).toBe('00ff80')
		let [read] = await db
			.select()
			.from(blobs)
			.where(eq(blobs.payload, payload))
			.execute({ signal })
		expect(read!.payload!.equals(payload)).toBe(true)
		let result = await db.query.blobs
			.findFirst({ where: { payload: { eq: payload } } })
			.execute({ signal })
		expect(result!.payload!.equals(payload)).toBe(true)
		let [empty] = await db
			.update(blobs)
			.set({ payload: Buffer.alloc(0) })
			.where(eq(blobs.id, 1))
			.returning()
			.execute({ signal })
		expect(empty!.payload!.equals(Buffer.alloc(0))).toBe(true)
		await db.update(blobs).set({ payload: null }).where(eq(blobs.id, 1)).execute({ signal })
		expect(await db.query.blobs.findFirst().execute({ signal })).toEqual({
			id: 1,
			payload: null,
		})
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${blobs}`, { timeout: 5000 })
	}
})

test('Buffer decoding respects the offset of a Uint8Array view', () => {
	let blobs = ydbTable('blobs', { data: bytes({ mode: 'buffer' }) })
	let view = Uint8Array.from([1, 2, 3, 4]).subarray(1, 3)
	expect(blobs.data.mapFromDriverValue(view).toString('hex')).toBe('0203')
	expect(() => blobs.data.mapToDriverValue(view)).toThrow(/Buffer/u)
})
