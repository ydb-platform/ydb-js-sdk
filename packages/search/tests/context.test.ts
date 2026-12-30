import { test as base, expect } from 'vitest'

import { DocumentConflictError, DocumentStore, SearchCollection } from '@ydbjs/search'
import { Uint32Type, Utf8Type } from '@ydbjs/value/primitive'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

test('passage context includes its center, clips at the document edges and stays in key order', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['documentId', 'chunkIndex'],
		fields: {
			documentId: new Utf8Type(),
			chunkIndex: new Uint32Type(),
			chunkCount: new Uint32Type(),
			version: new Utf8Type(),
			text: new Utf8Type(),
		},
	})
	await rows.create(signal)

	let id = 'guide#1'
	let version = 'v1'
	let chunks = Array.from({ length: 12 }, (_, chunkIndex) => ({
		documentId: id,
		chunkIndex,
		chunkCount: 12,
		version,
		text: 'part ' + chunkIndex,
	}))

	await rows.upsert([...chunks.toReversed(), { ...chunks[0]!, documentId: 'guide#10' }], signal)

	await using store = new DocumentStore(sql, { table })

	expect(await store.getChunks({ id, around: 0, before: 2, after: 1, version }, signal)).toEqual([
		{ chunkIndex: 0, text: 'part 0' },
		{ chunkIndex: 1, text: 'part 1' },
	])
	expect(await store.getChunks({ id, around: 10, before: 1, after: 2 }, signal)).toEqual([
		{ chunkIndex: 9, text: 'part 9' },
		{ chunkIndex: 10, text: 'part 10' },
		{ chunkIndex: 11, text: 'part 11' },
	])
	expect(await store.getChunks({ id, around: 3 }, signal)).toEqual([
		{ chunkIndex: 3, text: 'part 3' },
	])
	expect(await store.getChunks({ id, around: 12, before: 1 }, signal)).toEqual([])

	let key = { documentId: id, chunkIndex: 3 }
	await rows.patch(key, { version: 'v2' }, signal)
	await expect(store.getChunks({ id, around: 3, version }, signal)).rejects.toThrow(
		/Inconsistent document passage/
	)
	await rows.delete([key], signal)
	await expect(store.getChunks({ id, around: 3, before: 1 }, signal)).rejects.toThrow(
		/Missing document passages/
	)
})

test.runIf(process.env.YDB_SEARCH_HYBRID === '1')(
	'a search hit cannot read context from a replacement document or a deleted document',
	async ({ db: { sql, table }, signal }) => {
		await using store = new DocumentStore(sql, { table })
		await store.create(signal)
		let id = 'guide'
		await store.add({ id, chunks: ['first', 'backup', 'last'] }, signal)

		let [hit] = await store.search({ text: 'backup', limit: 1 }, signal)
		expect(hit?.chunkIndex).toBe(1)

		let context = { id, around: hit!.chunkIndex, before: 1, after: 1, version: hit!.version }
		expect((await store.getChunks(context, signal)).map((row) => row.text)).toEqual([
			'first',
			'backup',
			'last',
		])

		await store.add({ id, text: 'new' }, signal)
		await expect(store.getChunks(context, signal)).rejects.toBeInstanceOf(DocumentConflictError)

		await store.delete(id, signal)
		await expect(store.getChunks(context, signal)).rejects.toBeInstanceOf(DocumentConflictError)
		expect(await store.getChunks({ id, around: 0 }, signal)).toEqual([])
	}
)
