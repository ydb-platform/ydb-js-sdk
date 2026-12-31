import { defineRelations, eq, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { alias, createTable, int32, text, ydbTableCreator } from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('prefixed tables expose logical names and retain explicit and inferred column names in YDB', async ({
	signal,
}) => {
	let prefix = 'dx_casing_' + crypto.randomUUID().replaceAll('-', '') + '_'
	let table = ydbTableCreator((name) => prefix + name, 'snake_case')
	let accounts = table('accounts', {
		accountId: int32().primaryKey(),
		displayName: text('LegacyName').notNull(),
	})
	let tasks = table('tasks', {
		taskId: int32().primaryKey(),
		ownerId: int32().notNull(),
		taskName: text().notNull(),
	})
	let relations = defineRelations({ accounts, tasks }, (r) => ({
		accounts: { tasks: r.many.tasks() },
		tasks: { owner: r.one.accounts({ from: r.tasks.ownerId, to: r.accounts.accountId }) },
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	await db.execute(createTable(accounts), { signal })
	try {
		await db.execute(createTable(tasks), { signal })
		let account = { accountId: 1, displayName: 'Ada' }
		expect(await db.insert(accounts).values(account).returning().execute({ signal })).toEqual([
			account,
		])
		await db
			.insert(tasks)
			.values({ taskId: 2, ownerId: 1, taskName: 'initial' })
			.execute({ signal })
		let changed = await db
			.update(tasks)
			.set({ taskName: 'next' })
			.where(eq(tasks.taskId, 2))
			.returning({ label: tasks.taskName })
			.execute({ signal })
		expect(changed).toEqual([{ label: 'next' }])
		expect(
			await db.execute(sql`SELECT account_id, LegacyName FROM ${accounts}`, { signal })
		).toEqual([{ account_id: 1, LegacyName: 'Ada' }])
		let owner = alias(accounts, 'owner')
		let joined = await db
			.select()
			.from(tasks)
			.innerJoin(owner, (fields) => eq(fields.tasks.ownerId, fields.owner.accountId))
			.execute({ signal })
		expect(joined).toEqual([
			{ tasks: { taskId: 2, ownerId: 1, taskName: 'next' }, owner: account },
		])
		let result = await db.query.accounts
			.findMany({
				where: { displayName: 'Ada', tasks: { taskName: 'next' } },
				with: { tasks: { columns: { taskName: true }, orderBy: { taskId: 'asc' } } },
			})
			.execute({ signal })
		expect(result).toEqual([{ ...account, tasks: [{ taskName: 'next' }] }])
		let imported = await db
			.update(tasks)
			.set({ taskName: accounts.displayName })
			.from(accounts)
			.where(eq(tasks.ownerId, accounts.accountId))
			.returning()
			.execute({ signal })
		expect(imported).toEqual([{ taskId: 2, ownerId: 1, taskName: 'Ada' }])
		expect(() =>
			db
				.update(tasks)
				.set({ taskName: 'invalid' })
				.from(tasks)
				.where(eq(tasks.taskId, tasks.ownerId))
		).toThrow(/alias/u)
		let renamed = await db
			.insert(tasks)
			.values({ taskId: 2, ownerId: 99, taskName: 'unused' })
			.onConflictDoUpdate({ target: tasks.taskId, set: { taskName: 'renamed' } })
			.returning()
			.execute({ signal })
		expect(renamed).toEqual([{ taskId: 2, ownerId: 1, taskName: 'renamed' }])
	} finally {
		try {
			await db.execute(sql`DROP TABLE IF EXISTS ${tasks}`, { timeout: 5000 })
		} finally {
			await db.execute(sql`DROP TABLE IF EXISTS ${accounts}`, { timeout: 5000 })
		}
	}
})
