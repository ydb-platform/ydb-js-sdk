import type { YdbDatabase, YdbTransaction } from '@ydbjs/drizzle'
import { text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let users = ydbTable('users', { id: uint64().primaryKey(), name: text() })
let rows = db.transaction(async (tx) => {
	expectTypeOf(tx).toEqualTypeOf<YdbTransaction>()
	await tx.upsert(users).values({ id: 1n })
	// @ts-expect-error Only the database can start a transaction.
	tx.transaction(async () => {})
	// @ts-expect-error The transaction does not own the connection pool.
	await tx.close()
	return tx.select({ name: users.name }).from(users)
})
expectTypeOf(rows).toEqualTypeOf<Promise<{ name: string | null }[]>>()
