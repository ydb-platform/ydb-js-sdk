import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { expect, inject, onTestFinished, test, vi } from 'vitest'

import { compile } from '../src/dialect.ts'
import { type YdbDatabase, drizzle } from '../src/index.ts'
import { MigrationPendingError, migrate } from '../src/migrator.ts'

async function fixture(signal: AbortSignal) {
	let migrationsFolder = await mkdtemp(join(tmpdir(), 'ydb-migrations-'))
	onTestFinished(() => rm(migrationsFolder, { recursive: true, force: true }))
	let name = 'migration_' + crypto.randomUUID().replaceAll('-', '')
	let migrationsTable = name + '_history'
	let table = sql.identifier(name)
	let db = drizzle(inject('connectionString'))
	onTestFinished(async () => {
		await using cleanup = db
		await cleanup.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 })
		await cleanup.execute(sql`DROP TABLE IF EXISTS ${sql.identifier(migrationsTable)}`, {
			timeout: 5000,
		})
	})
	async function add(folder: string, ...steps: string[]) {
		let path = join(migrationsFolder, folder)
		await mkdir(path, { recursive: true })
		await writeFile(join(path, 'migration.sql'), steps.join('\n--> statement-breakpoint\n'))
		return path
	}
	return { db, name, table, add, config: { migrationsFolder, migrationsTable, signal } }
}

// A second connection can commit while the first runner holds a stale history snapshot.
function afterHistoryRead(db: YdbDatabase, run: () => Promise<void>) {
	let execute = db.execute.bind(db)
	return vi.spyOn(db, 'execute').mockImplementation(async (query, options) => {
		let result = await execute(query, options)
		if (compile(query).sql.startsWith('SELECT')) await run()
		return result
	})
}

async function pending(run: Promise<void>) {
	let error = await run.catch((cause: unknown) => cause)
	if (!(error instanceof MigrationPendingError))
		throw error ?? new Error('Expected a pending migration')
	return error
}

test('migration identity includes the folder, rejects rewrites and preserves both identical SQL files', async ({
	signal,
}) => {
	let { db, config, name, table, add } = await fixture(signal)
	await using observer = drizzle({ driver: db.$client.driver })
	let read = () => observer.execute(sql`SELECT n FROM ${table}`, { signal })
	await add(
		'20260101000000_create',
		`CREATE TABLE ${name} (id Int32, n Int32, PRIMARY KEY (id));`,
		`INSERT INTO ${name} (id, n) VALUES (1, 0);`
	)
	await migrate(db, config)
	let increment = `UPDATE ${name} SET n = n + 1 WHERE id = 1;`
	await add('20260101000001_first', increment)
	let path = await add('20260101000002_second', increment)
	await migrate(db, config)
	await migrate(observer, config)
	expect(await read()).toEqual([{ n: 2 }])

	await add('20260101000001_first', increment + '\n')
	await expect(migrate(db, config)).rejects.toThrow(/history differs/u)
	await add('20260101000001_first', increment)
	await rename(path, path + '_renamed')
	await expect(migrate(db, config)).rejects.toThrow(/history differs/u)
	await rm(path + '_renamed', { recursive: true })
	await expect(migrate(db, config)).rejects.toThrow(/history differs/u)
	expect(await read()).toEqual([{ n: 2 }])
})

test('a concurrent runner and a lost DDL reply cannot reissue the pending step', async ({
	signal,
}) => {
	let { db, config, name, table, add } = await fixture(signal)
	await using other = drizzle({ driver: db.$client.driver })
	let folder = '20260101000000_create'
	await add(
		folder,
		`CREATE TABLE ${name} (id Int32, PRIMARY KEY (id));`,
		`INSERT INTO ${name} (id) VALUES (1);`
	)
	let cause = new Error('lost DDL response')
	let retry = db.$client.retrySession.bind(db.$client)
	let concurrent: MigrationPendingError | undefined
	// Lose only the confirmation, after the real server executed the migration.
	using lost = vi.spyOn(db.$client, 'retrySession').mockImplementation(async (options, run) => {
		let result = await retry(options, run)
		if (options.retry?.budget === 1) {
			concurrent = await pending(migrate(other, config))
			throw cause
		}
		return result
	})
	let first = await pending(migrate(db, config))
	expect(first).toMatchObject({ migration: folder, step: 1, cause })
	expect(lost).toHaveBeenCalled()
	expect(concurrent).toMatchObject({ token: first.token, migration: folder, step: 1 })
	await expect(migrate(other, config)).rejects.toMatchObject({ token: first.token, step: 1 })
	expect(await other.execute(sql`SELECT id FROM ${table}`, { signal })).toEqual([])
	let resolve = { token: first.token, outcome: 'applied' } as const
	await migrate(other, { ...config, resolve })
	expect(await db.execute(sql`SELECT id FROM ${table}`, { signal })).toEqual([{ id: 1 }])
	await expect(migrate(db, { ...config, resolve })).rejects.toThrow(/pending token/u)
})

test('manual recovery retries only the verified missing step and consumes its token once', async ({
	signal,
}) => {
	let { db, config, name, table, add } = await fixture(signal)
	await add(
		'20260101000000_partial',
		`CREATE TABLE ${name} (id Int32, PRIMARY KEY (id));`,
		`INSERT INTO ${name} (id, n) VALUES (1, 7);`
	)
	let first = await pending(migrate(db, config))
	expect(first).toMatchObject({ step: 2 })
	let retry = { ...config, resolve: { token: first.token, outcome: 'not-applied' } } as const
	let second = await pending(migrate(db, retry))
	expect(second).toMatchObject({ step: 2 })
	expect(second.token).not.toBe(first.token)
	await expect(migrate(db, retry)).rejects.toThrow(/pending token/u)
	await db.execute(sql`ALTER TABLE ${table} ADD COLUMN n Int32`, { signal })
	let recovery = { ...config, resolve: { token: second.token, outcome: 'not-applied' } } as const
	await using other = drizzle({ driver: db.$client.driver })
	using race = afterHistoryRead(db, () => migrate(other, recovery))
	await expect(migrate(db, recovery)).rejects.toThrow(/Lost claim/u)
	expect(race).toHaveBeenCalled()
	expect(await other.execute(sql`SELECT id, n FROM ${table}`, { signal })).toEqual([
		{ id: 1, n: 7 },
	])
})

test('runners with different files cannot both claim the same history position', async ({
	signal,
}) => {
	let { db, config, name, table, add } = await fixture(signal)
	await using other = drizzle({ driver: db.$client.driver })
	await db.execute(sql`CREATE TABLE ${table} (id Int32, n Int32, PRIMARY KEY (id))`, { signal })
	await db.execute(sql`INSERT INTO ${table} (id, n) VALUES (1, 0)`, { signal })
	let path = await add('20260101000000_a', `UPDATE ${name} SET n = n + 1 WHERE id = 1;`)
	using race = afterHistoryRead(db, async () => {
		await rename(path, path + '_different')
		await migrate(other, config)
	})
	await expect(migrate(db, config)).rejects.toThrow(/PRECONDITION_FAILED/u)
	expect(race).toHaveBeenCalled()
	expect(await other.execute(sql`SELECT n FROM ${table}`, { signal })).toEqual([{ n: 1 }])
})

test('migration preflight refuses malformed folders, cancelled calls and reentrant clients', async ({
	signal,
}) => {
	let { db, config, add } = await fixture(signal)
	let reason = new Error('stop')
	await expect(migrate(db, { ...config, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
	await db.transaction(
		async () => {
			await expect(migrate(db, config)).rejects.toThrow(/same QueryClient/u)
		},
		{ signal }
	)
	await mkdir(join(config.migrationsFolder, '20260101000000_incomplete'))
	await expect(migrate(db, config)).rejects.toThrow(/Missing migration.sql/u)
	await add('20260101000000_incomplete', '   ')
	await expect(migrate(db, config)).rejects.toThrow(/non-empty migration.sql/u)
})

test('cancellation after a claim leaves its outcome pending until explicitly resolved', async ({
	signal,
}) => {
	let { db, config, name, table, add } = await fixture(signal)
	await add('20260101000000_create', `CREATE TABLE ${name} (id Int32, PRIMARY KEY (id));`)
	let controller = new AbortController()
	let reason = new Error('cancel deployment')
	let execute = db.execute.bind(db)
	// Interrupt between the durable claim and the first attempt to send DDL.
	using interrupt = vi.spyOn(db, 'execute').mockImplementation(async (query, options) => {
		let result = await execute(query, options)
		if (compile(query).sql.startsWith('INSERT')) controller.abort(reason)
		return result
	})
	let blocked = await pending(
		migrate(db, {
			...config,
			signal: AbortSignal.any([signal, controller.signal]),
			timeout: 5000,
		})
	)
	interrupt.mockRestore()
	expect(blocked.cause).toBe(reason)
	await expect(migrate(db, config)).rejects.toMatchObject({ token: blocked.token })
	await migrate(db, { ...config, resolve: { token: blocked.token, outcome: 'not-applied' } })
	expect(await db.execute(sql`SELECT id FROM ${table}`, { signal })).toEqual([])
})
