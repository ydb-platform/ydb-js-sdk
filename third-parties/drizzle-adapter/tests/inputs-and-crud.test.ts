import { expect, test } from 'vitest'
import { eq, sql as yql } from 'drizzle-orm'
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query'
import { drizzle } from '../src/index.ts'
import { createLiveContext } from './helpers/context.ts'
import { liveSchema, users, usersTableName, ydbUrl } from './helpers/schema.ts'

let live = createLiveContext()

test.for(['driver', 'client', 'string', 'options'] as const)(
	'executes with a schema through the %s input',
	async (source, { signal }) => {
		using driver = new Driver(ydbUrl)
		await using client = new QueryClient(driver)
		let db =
			source === 'options'
				? drizzle({ connectionString: ydbUrl, schema: liveSchema })
				: drizzle({ driver, client, string: ydbUrl }[source], { schema: liveSchema })
		try {
			await db.$client.ready(signal)
			expect(await db.execute(yql`select ${1} as ${yql.identifier('value')}`)).toEqual([
				{ value: 1 },
			])
			expect(db.query.users).toBeDefined()
		} finally {
			await db.$client.close()
		}
		expect(db.$client.client.closed).toBe(source !== 'client')
		expect(client.closed).toBe(false)
		await driver.ready(signal)
	}
)

test('runs builder CRUD against live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert two users, update one, delete one, then leave the table clean again'
	)
	let firstId = live.baseIntId + 101
	let secondId = live.baseIntId + 102

	live.log('crud', firstId, secondId)
	await live.deleteUserRows([firstId, secondId])

	try {
		await live.db.insert(users).values([
			{ id: firstId, name: 'rarity' },
			{ id: secondId, name: 'applejack' },
		])

		let inserted = live.sortById(
			(await live.db
				.select()
				.from(users)
				.where(yql`${users.id} IN (${firstId}, ${secondId})`)) as Array<{
				id: number
				name: string
			}>
		)

		expect(inserted).toEqual([
			{ id: firstId, name: 'rarity' },
			{ id: secondId, name: 'applejack' },
		])

		await live.db.update(users).set({ name: 'rarity updated' }).where(eq(users.id, firstId))
		await live.db.delete(users).where(eq(users.id, secondId))

		let remaining = (await live.db
			.select()
			.from(users)
			.where(yql`${users.id} IN (${firstId}, ${secondId})`)) as Array<{
			id: number
			name: string
		}>

		expect(remaining).toEqual([{ id: firstId, name: 'rarity updated' }])
	} finally {
		await live.deleteUserRows([firstId, secondId])
	}
})

test('runs db helpers against live YDB', async (t) => {
	if (!live.requireLiveYdb(t)) return
	live.describeDbChange(
		t,
		'insert one user, read it through execute/all/get/values helpers, then delete it and confirm helper-layer logging'
	)
	let id = live.baseIntId + 151

	live.liveQueryLog.length = 0
	live.log('helpers', id)
	await live.deleteUserRows([id])

	try {
		await live.db.execute(live.db.insert(users).values({ id, name: 'sunset shimmer' }))

		let selectQuery = live.db.select().from(users).where(eq(users.id, id))
		let selectedRows = (await selectQuery.prepare('select_user_prepared').execute()) as Array<{
			id: number
			name: string
		}>
		let executeRows = await live.db.execute<Array<{ id: number; name: string }>>(selectQuery)
		let allRows = await live.db.all<{ id: number; name: string }>(selectQuery)
		let oneRow = await live.db.get<{ id: number; name: string }>(selectQuery)
		let valueRows = await live.db.values<[number, string]>(selectQuery)

		expect(selectedRows).toEqual([{ id, name: 'sunset shimmer' }])
		expect(executeRows).toEqual([{ id, name: 'sunset shimmer' }])
		expect(allRows).toEqual([{ id, name: 'sunset shimmer' }])
		expect(oneRow).toEqual({ id, name: 'sunset shimmer' })
		expect(valueRows).toEqual([[id, 'sunset shimmer']])

		await live.db.execute(
			live.db.update(users).set({ name: 'sunset updated' }).where(eq(users.id, id))
		)
		await live.db.execute(live.db.delete(users).where(eq(users.id, id)))

		let remainingRows = await live.db.select().from(users).where(eq(users.id, id))
		expect(remainingRows).toEqual([])
		expect(
			live.liveQueryLog.some(({ query }) =>
				query.includes(`insert into \`${usersTableName}\``)
			)
		).toBe(true)
		expect(live.liveQueryLog.some(({ query }) => query.includes('update'))).toBe(true)
		expect(live.liveQueryLog.some(({ query }) => query.includes('delete from'))).toBe(true)
	} finally {
		await live.deleteUserRows([id])
	}
})
