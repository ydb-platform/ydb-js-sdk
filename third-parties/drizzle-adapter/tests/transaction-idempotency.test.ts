import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import { QueryClient } from '@ydbjs/query'
import { drizzle } from '../src/index.ts'

test.for([false, true])(
	'honors idempotent=%s for a read-only callback',
	async (idempotent, { signal }) => {
		using driver = new Driver(inject('connectionString'))
		await driver.ready(signal)
		await using client = new QueryClient(driver)
		let db = drizzle(client)
		let callbacks = 0

		let result = db.transaction(
			async (tx) => {
				await tx.execute(sql`SELECT 1 AS value`)
				if (++callbacks === 1) {
					// A conditional retry after a side effect can repeat the entire callback.
					throw new YDBError(StatusIds_StatusCode.UNDETERMINED, [])
				}
				return callbacks
			},
			{ accessMode: 'read only', idempotent }
		)

		let outcome = await result.then(
			() => 'returned',
			() => 'rejected'
		)
		expect({ outcome, callbacks }).toEqual(
			idempotent
				? { outcome: 'returned', callbacks: 2 }
				: { outcome: 'rejected', callbacks: 1 }
		)
	}
)
