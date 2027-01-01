import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	boolean,
	double,
	int32,
	int64,
	text,
	timestamp,
	uint32,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('YDB decodes the wire types selected by Drizzle column encoders', async ({ signal }) => {
	await using db = drizzle(inject('connectionString'))
	let fields = ydbTable('events', {
		id: uint64(),
		code: uint32(),
		delta: int32(),
		total: int64(),
		active: boolean(),
		amount: double(),
		label: text(),
		created: timestamp(),
	})
	let created = Temporal.Instant.from('2025-01-02T03:04:05.123456Z')
	let input = {
		id: 2n ** 64n - 1n,
		code: 2 ** 32 - 1,
		delta: -7,
		total: -(2n ** 63n),
		active: false,
		amount: 1.5,
		label: 'тест',
		created,
	}
	let [row] = await db.execute(
		sql`SELECT
		${sql.param(input.id, fields.id)} AS id,
		${sql.param(input.code, fields.code)} AS code,
		${sql.param(input.delta, fields.delta)} AS delta,
		${sql.param(input.total, fields.total)} AS total,
		${sql.param(input.active, fields.active)} AS active,
		${sql.param(input.amount, fields.amount)} AS amount,
		${sql.param(input.label, fields.label)} AS label,
		${sql.param(input.created, fields.created)} AS created`,
		{ signal }
	)
	expect(row).toEqual(input)
	expect((row!.created as Temporal.Instant).epochNanoseconds).toBe(created.epochNanoseconds)
})
