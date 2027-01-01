import type { YdbDatabase } from '@ydbjs/drizzle'
import { type MigrationConfig, MigrationPendingError, migrate } from '@ydbjs/drizzle/migrator'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
declare let pending: MigrationPendingError
let config: MigrationConfig = { migrationsFolder: './drizzle', migrationsTable: 'history' }

expectTypeOf(migrate(db, config)).toEqualTypeOf<Promise<void>>()
migrate(db, { ...config, signal: AbortSignal.timeout(1000), timeout: 500 })
migrate(db, { ...config, resolve: { token: pending.token, outcome: 'applied' } })
// @ts-expect-error Recovery must identify the exact pending attempt.
migrate(db, { ...config, resolve: { outcome: 'not-applied' } })
db.transaction(async (tx) => {
	// @ts-expect-error DDL cannot run inside a YDB transaction.
	await migrate(tx, config)
})
