import { randomUUID } from 'node:crypto'

import { LocalFilesystem, Workspace } from '@mastra/core/workspace'
import { Driver } from '@ydbjs/core'
import { expect, inject, test } from 'vitest'

import { YDBVector } from '../src/index.ts'

test('Workspace vector search sees complete file replacements and explicit deletions', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	let config = { id: randomUUID(), driver }
	let indexName = 'files'
	let file = 'docs/guide.md'
	let neighbor = 'docs/guide.md#chunk-0'

	await using writer = new YDBVector({ ...config, maxGroupRows: 3 })

	async function embed(text: string) {
		if (text === 'failed') throw new Error('Embedding failed')
		return [1, 0]
	}

	async function replace(sourceFile: string, chunks: string[]) {
		let vectors = await Promise.all(chunks.map(embed))

		return writer.upsert({
			indexName,
			ids: chunks.map((_, i) => JSON.stringify([sourceFile, i])),
			metadata: chunks.map((text) => ({ sourceFile, text })),
			vectors,
			deleteFilter: { sourceFile },
			signal,
		})
	}

	async function search() {
		await using vectorStore = new YDBVector({ ...config, disableInit: true })
		let workspace = new Workspace({
			filesystem: new LocalFilesystem({ basePath: process.cwd(), readOnly: true }),
			vectorStore,
			searchIndexName: indexName,
			embedder: embed,
		})

		try {
			let hits = await workspace.search('guide', { mode: 'vector', topK: 10 })
			return hits.map((hit) => hit.content).sort()
		} finally {
			await workspace.destroy()
		}
	}

	await writer.createIndex({ indexName, dimension: 2, metadataFields: ['sourceFile'], signal })

	try {
		await replace(file, ['first', 'second', 'third'])
		await replace(neighbor, ['neighbor'])
		expect(await search()).toEqual(['first', 'neighbor', 'second', 'third'])

		await expect(replace(file, ['new', 'failed'])).rejects.toThrow(/Embedding failed/)
		expect(await search()).toEqual(['first', 'neighbor', 'second', 'third'])

		await expect(replace(file, ['a', 'b', 'c', 'd'])).rejects.toThrow(/maxRows/)
		expect(await search()).toEqual(['first', 'neighbor', 'second', 'third'])

		await replace(file, ['updated'])
		expect(await search()).toEqual(['neighbor', 'updated'])

		let deletion = { indexName, filter: { sourceFile: file }, signal }
		await writer.deleteVectors(deletion)
		await writer.deleteVectors(deletion)
		expect(await search()).toEqual(['neighbor'])

		await writer.deleteVectors({ indexName, filter: { sourceFile: neighbor }, signal })
		expect(await search()).toEqual([])
	} finally {
		await writer.deleteIndex({ indexName, signal: AbortSignal.timeout(15_000) })
	}
})
