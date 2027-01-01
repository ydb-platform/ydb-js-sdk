import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { type SQL, sql } from 'drizzle-orm'
import { type MigrationMeta, readMigrationFiles } from 'drizzle-orm/migrator'
import type { ExecuteOptions, YdbDatabase } from './index.js'
import { assertIndependent } from './session.js'

export interface MigrationConfig extends ExecuteOptions {
	/** Directory containing YYYYMMDDHHMMSS_name/migration.sql files in YQL. */
	migrationsFolder: string
	/** Use a dedicated table for each independent migration history. */
	migrationsTable?: string
	/**
	 * Stop all other runners and verify the pending step on the server first.
	 * 'applied' confirms the whole step. 'not-applied' authorizes one new attempt.
	 * Never retry a step that might still be running or has partially taken effect.
	 */
	resolve?: { token: string; outcome: 'applied' | 'not-applied' }
}

export class MigrationPendingError extends Error {
	override name = 'MigrationPendingError'
	readonly migration: string
	/** One-based index of the block delimited by --> statement-breakpoint. */
	readonly step: number
	readonly token: string

	constructor(migration: string, step: number, token: string, options?: ErrorOptions) {
		super(
			`Migration "${migration}" step ${step} is running or its outcome is unknown. Stop other runners and verify its effects before using resolve.`,
			options
		)
		this.migration = migration
		this.step = step
		this.token = token
	}
}

function loadMigrations(migrationsFolder: string) {
	let migrations = readMigrationFiles({ migrationsFolder })
	let names = new Set(migrations.map((migration) => migration.name))
	// Drizzle skips folders without migration.sql, including incomplete deployments.
	for (let entry of readdirSync(migrationsFolder, { withFileTypes: true })) {
		if (entry.isDirectory() && /^\d{14}/u.test(entry.name) && !names.has(entry.name)) {
			throw new Error(`Missing migration.sql in "${entry.name}"`)
		}
	}
	for (let migration of migrations) {
		migration.sql = migration.sql.filter((step) => step.trim())
		if (!/^\d{14}(?:_|$)/u.test(migration.name) || !migration.sql.length) {
			throw new Error(
				`Expected a timestamped folder and non-empty migration.sql in "${migration.name}"`
			)
		}
	}
	return migrations
}

function checkHistory(migrations: MigrationMeta[], history: Record<string, unknown>[]) {
	for (let [id, row] of history.entries()) {
		let migration = migrations[id]
		if (
			row.id !== id ||
			!migration ||
			row.name !== migration.name ||
			row.hash !== migration.hash
		) {
			throw new Error(
				`Migration history differs at "${row.name}". Restore the original folders and SQL before continuing.`
			)
		}
		let { applied_steps: applied, token } = row
		if (token === '' && applied === migration.sql.length) continue
		if (
			typeof token !== 'string' ||
			!token ||
			id !== history.length - 1 ||
			typeof applied !== 'number' ||
			!Number.isInteger(applied) ||
			applied < 0 ||
			applied >= migration.sql.length
		) {
			throw new Error(`Invalid migration history for "${migration.name}"`)
		}
		return { id, applied, token }
	}
	return undefined
}

/**
 * Apply an append-only sequence of Drizzle v1 migration folders. Each block between
 * breakpoints runs independently. YDB cannot commit DDL together with a history write.
 * A single timeout covers the entire run. Cancellation can leave a pending step.
 * Concurrent runs may fail on a busy step or an INSERT conflict. Run migrate again
 * after the other runner exits to inspect the durable state.
 */
export async function migrate(
	db: Pick<YdbDatabase, '$client' | 'execute'>,
	config: MigrationConfig
): Promise<void> {
	let {
		migrationsFolder,
		migrationsTable = '__drizzle_migrations',
		resolve,
		signal,
		timeout,
	} = config
	let client = db.$client
	if (!client) throw new TypeError('Expected a database outside a transaction')
	assertIndependent(client)
	if (timeout !== undefined) {
		let deadline = AbortSignal.timeout(timeout)
		signal = signal ? AbortSignal.any([signal, deadline]) : deadline
	}
	signal?.throwIfAborted()
	if (!migrationsFolder?.trim() || !migrationsTable?.trim()) {
		throw new TypeError('Expected a migrations folder and a non-empty history table name')
	}
	let outcome = resolve?.outcome
	let expected = resolve?.token
	if (
		resolve !== undefined &&
		(!expected || (outcome !== 'applied' && outcome !== 'not-applied'))
	) {
		throw new TypeError('Expected a token and an explicit applied or not-applied outcome')
	}
	let migrations = loadMigrations(migrationsFolder)
	let table = sql.identifier(migrationsTable)
	let execute = (query: SQL) => db.execute(query, { signal })
	await execute(sql`CREATE TABLE IF NOT EXISTS ${table} (
		id Int32 NOT NULL, name Utf8 NOT NULL, hash Utf8 NOT NULL,
		applied_steps Int32 NOT NULL, token Utf8 NOT NULL, PRIMARY KEY (id)
	)`)
	let history = await execute(
		sql`SELECT id, name, hash, applied_steps, token FROM ${table} ORDER BY id`
	)
	let pending = checkHistory(migrations, history)
	if (resolve && expected !== pending?.token) {
		throw new Error('Recovery requires the current pending token')
	}
	if (pending && !resolve) {
		throw new MigrationPendingError(
			migrations[pending.id]!.name,
			pending.applied + 1,
			pending.token
		)
	}

	// The position is unique even if two runners disagree about the next file.
	// A stalled runner could still execute DDL after a lease expires, so claims never expire.
	/* oxlint-disable no-await-in-loop -- every step requires confirmation of its predecessor */
	for (let id = pending?.id ?? history.length; id < migrations.length; id++) {
		let migration = migrations[id]!
		let prior = pending?.id === id ? pending : undefined
		let applied = prior ? prior.applied + (outcome === 'applied' ? 1 : 0) : 0
		let previous = prior?.token
		while (true) {
			let token = applied === migration.sql.length ? '' : randomUUID()
			if (previous === undefined) {
				await execute(sql`INSERT INTO ${table} (id, name, hash, applied_steps, token)
					VALUES (${id}, ${migration.name}, ${migration.hash}, 0, ${token})`)
			} else {
				let rows =
					await execute(sql`UPDATE ${table} SET applied_steps = ${applied}, token = ${token}
					WHERE id = ${id} AND token = ${previous} RETURNING token`)
				if (rows[0]?.token !== token)
					throw new Error(`Lost claim for migration "${migration.name}"`)
			}
			if (!token) break

			try {
				// ExecuteQuery has no operation ID to deduplicate a lost reply.
				await client.retrySession({ signal, retry: { budget: 1 } }, (session) =>
					session.execute(migration.sql[applied]!)
				)
			} catch (cause) {
				throw new MigrationPendingError(migration.name, applied + 1, token, { cause })
			}
			previous = token
			applied++
		}
	}
	/* oxlint-enable no-await-in-loop */
}
