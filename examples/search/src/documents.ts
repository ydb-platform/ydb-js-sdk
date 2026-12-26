import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { DocumentStore } from '@ydbjs/search'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)

let table = `manuals_${randomUUID().replaceAll('-', '')}`
let signal = AbortSignal.timeout(120_000)

await using manuals = new DocumentStore(sql, { table })

try {
	await manuals.create(signal)
	await manuals.validate(signal)

	let id = 'manual-42'
	let first = await manuals.add(
		{
			id,
			chunks: ['Create a database backup.', 'Restore a backup from the archive.'],
			metadata: { language: 'en' },
		},
		signal
	)

	let matches = await manuals.search({ text: 'restore backup', limit: 5 }, signal)

	assert.equal(matches[0]?.id, id)
	assert.equal(matches[0]?.chunkIndex, 1)

	console.log('Matching passages', matches)

	await manuals.add(
		{
			id,
			text: 'Create a scheduled backup.',
			metadata: { language: 'en' },
			expectedVersion: first.version,
		},
		signal
	)

	assert.deepEqual(await manuals.search({ text: 'archive', limit: 5 }, signal), [])
	assert.deepEqual((await manuals.get(id, signal))?.chunks, ['Create a scheduled backup.'])

	await manuals.delete(id, signal)
} finally {
	await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
}
