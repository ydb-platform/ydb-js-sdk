import { query } from '@ydbjs/query'
import { randomUUID } from 'node:crypto'
import { expect, inject, test } from 'vitest'
import { relations, sql as yql } from 'drizzle-orm'
import { Interval64, Timestamp64 } from '@ydbjs/value/primitive'
import { Driver } from '@ydbjs/core'
import { YdbDriver, drizzle } from '../src/index.ts'
import { currentUtcDate, currentUtcDatetime, currentUtcTimestamp } from '../src/sql.ts'
import {
	date,
	date32,
	datetime,
	datetime64,
	decimal,
	double,
	dyNumber,
	integer,
	interval,
	interval64,
	timestamp,
	timestamp64,
	uuid,
	ydbTable,
} from '../src/schema.ts'

test('preserves Drizzle column and clock helper types through real YDB', async (tc) => {
	using core = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	let adapter = new YdbDriver(core)
	await using client = adapter.client
	void client
	let db = drizzle(adapter)
	let columns = ydbTable('scalar_codecs', {
		legacyDate: date(),
		legacyDatetime: datetime(),
		legacyTimestamp: timestamp(),
		date: date32(),
		datetime: datetime64(),
		timestamp: timestamp64(),
		interval: interval(),
		interval64: interval64(),
		decimal: decimal(22, 9),
		dyNumber: dyNumber(),
		double: double(),
		uuid: uuid(),
	})
	let values = {
		legacyDate: new Date('2025-01-01T00:00:00Z'),
		legacyDatetime: new Date('2025-01-01T12:34:56Z'),
		legacyTimestamp: new Date('2025-01-01T12:34:56.123Z'),
		date: new Date('1969-12-31T00:00:00Z'),
		datetime: new Date('1969-12-31T23:59:59Z'),
		timestamp: new Date('1969-12-31T23:59:59.001Z'),
		interval: -4_294_967_297,
		interval64: -9_007_199_254_740_993n,
		decimal: '123.456000001',
		dyNumber: '1234567890.123',
		double: 16777217,
		uuid: '00112233-4455-6677-8899-aabbccddeeff',
	}
	let rows = await db.transaction(
		async () =>
			db
				.select({
					legacyDate: yql`${yql.param(values.legacyDate, columns.legacyDate)}`.mapWith(
						columns.legacyDate
					),
					legacyDatetime:
						yql`${yql.param(values.legacyDatetime, columns.legacyDatetime)}`.mapWith(
							columns.legacyDatetime
						),
					legacyTimestamp:
						yql`${yql.param(values.legacyTimestamp, columns.legacyTimestamp)}`.mapWith(
							columns.legacyTimestamp
						),
					date: yql`${yql.param(values.date, columns.date)}`.mapWith(columns.date),
					datetime: yql`${yql.param(values.datetime, columns.datetime)}`.mapWith(
						columns.datetime
					),
					timestamp: yql`${yql.param(values.timestamp, columns.timestamp)}`.mapWith(
						columns.timestamp
					),
					interval: yql`${yql.param(values.interval, columns.interval)}`.mapWith(
						columns.interval
					),
					interval64: yql`${yql.param(values.interval64, columns.interval64)}`.mapWith(
						columns.interval64
					),
					decimal: yql`${yql.param(values.decimal, columns.decimal)}`.mapWith(
						columns.decimal
					),
					dyNumber: yql`${yql.param(values.dyNumber, columns.dyNumber)}`.mapWith(
						columns.dyNumber
					),
					double: yql`${yql.param(values.double, columns.double)}`.mapWith(
						columns.double
					),
					uuid: yql`${yql.param(values.uuid, columns.uuid)}`.mapWith(columns.uuid),
					currentDate: currentUtcDate(),
					currentDatetime: currentUtcDatetime(),
					currentTimestamp: currentUtcTimestamp(),
				})
				.execute(),
		{ signal: tc.signal }
	)
	expect(rows).toHaveLength(1)
	let [row] = rows as [Record<string, unknown>]
	expect(row).toEqual({
		...values,
		dyNumber: expect.any(String),
		currentDate: expect.any(Date),
		currentDatetime: expect.any(Date),
		currentTimestamp: expect.any(Date),
	})
	expect(Number(row.dyNumber)).toBe(Number(values.dyNumber))
})

test('relational queries preserve typed fields and exact temporal relationship keys', async (tc) => {
	using core = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	let adapter = new YdbDriver(core)
	await using client = adapter.client
	void client
	await using sql = query(core)
	let suffix = randomUUID().replaceAll('-', '')
	let parentsName = `rel_parents_${suffix}`
	let childrenName = `rel_children_${suffix}`
	let parents = ydbTable(parentsName, { id: integer().notNull(), stamp: timestamp64().notNull() })
	let children = ydbTable(childrenName, {
		id: integer().notNull(),
		stamp: timestamp64().notNull(),
		elapsed: interval64().notNull(),
	})
	let db = drizzle(adapter, {
		schema: {
			parents,
			children,
			parentRelations: relations(parents, ({ many }) => ({ children: many(children) })),
			childRelations: relations(children, ({ one }) => ({
				parent: one(parents, {
					fields: [children.stamp],
					references: [parents.stamp],
				}),
			})),
		},
	})
	let parentPath = sql.identifier(parentsName)
	let childPath = sql.identifier(childrenName)
	try {
		await sql`CREATE TABLE ${parentPath} (id Int32 NOT NULL, stamp Timestamp64 NOT NULL, PRIMARY KEY (id))`.signal(
			tc.signal
		)
		await sql`CREATE TABLE ${childPath} (id Int32 NOT NULL, stamp Timestamp64 NOT NULL, elapsed Interval64 NOT NULL, PRIMARY KEY (id))`.signal(
			tc.signal
		)
		let first = new Timestamp64(-1002n)
		let second = new Timestamp64(-1001n)
		let elapsed = new Interval64(-9_007_199_254_740_993n)
		await sql`UPSERT INTO ${parentPath} (id, stamp) VALUES (1, ${first}), (2, ${second})`.signal(
			tc.signal
		)
		await sql`UPSERT INTO ${childPath} (id, stamp, elapsed) VALUES (11, ${first}, ${elapsed}), (22, ${second}, ${elapsed})`.signal(
			tc.signal
		)
		let rows = await db.transaction(
			async () =>
				db.query.parents.findMany({
					orderBy: (fields, { asc }) => asc(fields.id),
					columns: { id: true },
					with: { children: true },
				}),
			{ signal: tc.signal }
		)
		expect(rows).toEqual([
			{
				id: 1,
				children: [{ id: 11, stamp: new Date(-1), elapsed: -9_007_199_254_740_993n }],
			},
			{
				id: 2,
				children: [{ id: 22, stamp: new Date(-1), elapsed: -9_007_199_254_740_993n }],
			},
		])
	} finally {
		await sql`DROP TABLE IF EXISTS ${childPath}`.signal(AbortSignal.timeout(5000))
		await sql`DROP TABLE IF EXISTS ${parentPath}`.signal(AbortSignal.timeout(5000))
	}
})
