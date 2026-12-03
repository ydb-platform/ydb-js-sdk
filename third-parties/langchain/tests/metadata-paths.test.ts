import { randomUUID } from 'node:crypto'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { Driver } from '@ydbjs/core'
import { expect, inject, test } from 'vitest'

import { YDBVectorStore } from '../src/index.ts'

test('matches literal JSON path components without changing nested paths', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using store = new YDBVectorStore(new FakeEmbeddings(), {
		driver,
		table: 'metadata_paths_' + randomUUID().replaceAll('-', ''),
	})
	try {
		let key = String.raw`path\name`
		let label = "editor's name"
		await store.addDocuments([
			{
				id: 'literal',
				pageContent: 'literal',
				metadata: {
					[key]: "editor's shelf",
					[label]: 'yes',
					'team.name': 'match',
					team: { name: 'other' },
				},
			},
			{
				id: 'nested',
				pageContent: 'nested',
				metadata: { 'team.name': 'other', team: { name: 'match' } },
			},
		])
		let filters = [
			[JSON.stringify(label), 'yes', 'literal'],
			[JSON.stringify(key), "editor's shelf", 'literal'],
			[JSON.stringify('team.name'), 'match', 'literal'],
			['team.name', 'match', 'nested'],
		] as const
		await Promise.all(
			filters.map(async ([field, value, id]) => {
				let matches = await store.similaritySearch('item', 2, { [field]: value })
				expect(matches.map((doc) => doc.id)).toEqual([id])
			})
		)
	} finally {
		await store.drop()
	}
})
