import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test } from 'vitest'

import { createYDBSearchTool } from '../src/index.ts'

test('the tool searches only the authorized rows and returns selected fields', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)

	let table = 'mastra_guides_' + crypto.randomUUID().replaceAll('-', '')
	await using guides = new SearchCollection(sql, {
		table,
		id: new Utf8Type(),
		fields: {
			body: new Utf8Type(),
			workspace: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await guides.create(signal)

	try {
		await guides.upsert(
			[
				{ id: 'other', workspace: 'private', body: 'Internal', embedding: [1, 0] },
				{ id: 'a', workspace: 'public', body: 'Guide', embedding: [0, 1] },
			],
			signal
		)

		let tool = createYDBSearchTool({
			id: 'search-guides',
			description: 'Search public guides.',
			search: (text, operation) => {
				let vector = text === 'guide' ? [1, 0] : [0, 1]

				return guides.knn(
					{
						field: 'embedding',
						vector,
						similarity: 'cosine',
						filter: { workspace: 'public' },
						fields: ['body'],
						limit: 1,
					},
					operation
				)
			},
			passage: ({ id, fields }) => ({ id, text: fields.body }),
		})

		let execute = tool.execute!
		expect(await execute({ text: 'guide' }, { abortSignal: signal })).toEqual([
			{ id: 'a', text: 'Guide' },
		])

		await guides.patch('a', { body: 'New guide' }, signal)
		expect(await execute({ text: 'guide' }, { abortSignal: signal })).toEqual([
			{ id: 'a', text: 'New guide' },
		])
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})
