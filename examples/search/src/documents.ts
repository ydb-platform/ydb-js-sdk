import assert from 'node:assert/strict'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { DocumentStore } from '@ydbjs/search'

import { temporaryTable } from './temporary-table.js'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a YDB database with schema write access.')

using driver = new Driver(connectionString)
await using sql = query(driver)
await using table = temporaryTable(sql, 'manuals')

let signal = AbortSignal.timeout(120_000)

await using manuals = new DocumentStore(sql, { table: table.name })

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

let original = await manuals.get(id, signal)
assert.deepEqual(original?.chunks, [
	'Create a database backup.',
	'Restore a backup from the archive.',
])

let matches = await manuals.search({ text: 'restore backup', limit: 5 }, signal)

let [hit] = matches
assert(hit)
assert.equal(hit.id, id)
assert.equal(hit.chunkIndex, 1)

let context = await manuals.getChunks(
	{ id: hit.id, around: hit.chunkIndex, before: 1, after: 1, version: hit.version },
	signal
)

assert.deepEqual(
	context.map((chunk) => chunk.text),
	original?.chunks
)
console.log('Matching passages', matches)
console.log('Passage context', context)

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

assert.equal(await manuals.delete(id, signal), true)
assert.equal(await manuals.get(id, signal), undefined)
