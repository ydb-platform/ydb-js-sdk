import { randomUUID } from 'node:crypto'

import type { SQLClient } from '@ydbjs/query'

export function temporaryTable(sql: SQLClient, prefix: string) {
	let name = `${prefix}_${randomUUID().replaceAll('-', '')}`

	return {
		name,

		// DocumentStore.create() can leave a table behind if index creation fails.
		async [Symbol.asyncDispose]() {
			let signal = AbortSignal.timeout(15_000)

			await sql`DROP TABLE IF EXISTS ${sql.identifier(name)}`.signal(signal)
		},
	}
}
