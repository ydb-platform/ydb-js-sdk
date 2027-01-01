import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	LocalFilesystem,
	WORKSPACE_TOOLS,
	Workspace,
	createWorkspaceTools,
} from '@mastra/core/workspace'
import { YDBVector } from '@ydbjs/mastra'

let connectionString = process.env['YDB_CONNECTION_STRING']
assert(connectionString, 'Set YDB_CONNECTION_STRING to a test database with schema write access.')

let indexName = 'files'
let maxGroupRows = 128
let signal = AbortSignal.timeout(60_000)

await using store = new YDBVector({ id: randomUUID(), connectionString, maxGroupRows })

let basePath = await mkdtemp(join(tmpdir(), 'ydb-workspace-'))
let filesystem = new LocalFilesystem({ basePath, readOnly: true })

// Use the same model for file chunks and queries.
async function embed(text: string) {
	return text.toLowerCase().includes('restore') ? [0, 1] : [1, 0]
}

function removeFile(sourceFile: string) {
	return store.deleteVectors({ indexName, filter: { sourceFile }, signal })
}

async function replaceFile(sourceFile: string) {
	let content = await filesystem.readFile(sourceFile, { encoding: 'utf-8' })
	let chunks = content
		.toString()
		.split(/\r?\n\r?\n/)
		.map((part) => part.trim())
		.filter(Boolean)

	if (chunks.length === 0) return removeFile(sourceFile)

	assert(chunks.length <= maxGroupRows, 'Too many chunks for one atomic replacement.')
	let vectors = await Promise.all(chunks.map(embed))

	await store.upsert({
		indexName,
		deleteFilter: { sourceFile },
		ids: chunks.map((_, i) => JSON.stringify([sourceFile, i])),
		metadata: chunks.map((text) => ({ sourceFile, text })),
		vectors,
		signal,
	})
}

let workspace = new Workspace({
	filesystem,
	vectorStore: store,
	searchIndexName: indexName,
	embedder: embed,
	tools: {
		enabled: false,
		[WORKSPACE_TOOLS.SEARCH.SEARCH]: { enabled: true },
	},
})

function search() {
	return workspace.search('How do I restore a backup?', { mode: 'vector', topK: 5 })
}

try {
	await store.createIndex({ indexName, dimension: 2, metadataFields: ['sourceFile'], signal })

	let tools = await createWorkspaceTools(workspace)
	assert.deepEqual(Object.keys(tools), [WORKSPACE_TOOLS.SEARCH.SEARCH])

	let sourceFile = 'backups.md'
	let path = join(basePath, sourceFile)

	await writeFile(path, 'Create a snapshot.\n\nRestore from the archive.')
	await replaceFile(sourceFile)

	let initial = await search()
	assert.equal(initial.length, 2)
	assert.equal(initial[0]?.content, 'Restore from the archive.')
	assert.equal(initial[0]?.metadata?.['sourceFile'], sourceFile)
	console.log('Original match', initial[0]?.content)

	await writeFile(path, 'Restore from the latest snapshot.')
	await replaceFile(sourceFile)

	let updated = await search()
	assert.deepEqual(
		updated.map((hit) => hit.content),
		['Restore from the latest snapshot.']
	)
	console.log('After replacement', updated[0]?.content)

	await unlink(path)

	// A failed read is not a deletion event.
	await assert.rejects(replaceFile(sourceFile))
	assert.deepEqual(await search(), updated)

	await removeFile(sourceFile)
	assert.deepEqual(await search(), [])
	console.log('No matches after deletion')
} finally {
	await Promise.all([
		workspace.destroy(),
		rm(basePath, { recursive: true, force: true }),
		store.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) }),
	])
}
