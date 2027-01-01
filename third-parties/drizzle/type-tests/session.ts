import { type YdbDatabase, drizzle } from '@ydbjs/drizzle'
import type { QueryClient, SQLClient } from '@ydbjs/query'
import { sql } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let queryClient: QueryClient
declare let tag: SQLClient

let db = drizzle({ queryClient })
expectTypeOf(drizzle({ sql: tag })).toEqualTypeOf<YdbDatabase>()
expectTypeOf(db.execute(sql`SELECT 1`)).toEqualTypeOf<Promise<Record<string, unknown>[]>>()

// @ts-expect-error The pool must have a single owner.
drizzle({ queryClient, connectionString: 'grpc://localhost/local' })
// @ts-expect-error Only Drizzle SQL fragments can supply bindings.
db.execute('SELECT 1')
