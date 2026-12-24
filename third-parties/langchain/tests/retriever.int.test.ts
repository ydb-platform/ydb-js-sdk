import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test } from 'vitest'

import { YDBRetriever } from '../src/index.ts'

test('a retriever uses the application filter, selected fields and native order', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)

	let table = 'lc_retriever_' + crypto.randomUUID().replaceAll('-', '')
	await using articles = new SearchCollection(sql, {
		table,
		id: new Utf8Type(),
		fields: {
			body: new Utf8Type(),
			language: new Utf8Type(),
			embedding: { vector: Float32Vector, dimensions: 2 },
		},
	})

	await articles.create(signal)

	try {
		await articles.upsert(
			[
				{ id: 'a', language: 'en', body: 'Backup', embedding: [1, 0] },
				{ id: 'b', language: 'en', body: 'Recovery', embedding: [2, 0] },
				{ id: 'c', language: 'fr', body: 'Sauvegarde', embedding: [0, 0] },
			],
			signal
		)

		let retriever = new YDBRetriever({
			search: (text, operation) => {
				let vector = text === 'backup' ? [0, 0] : [2, 0]

				return articles.knn(
					{
						field: 'embedding',
						vector,
						distance: 'euclidean',
						filter: { language: 'en' },
						fields: ['body'],
						limit: 2,
					},
					operation
				)
			},

			document: ({ id, fields, score }) => ({
				id,
				pageContent: fields.body,
				metadata: { distance: score },
			}),
		})

		let results = await retriever.invoke('backup', { signal, configurable: { language: 'fr' } })
		expect(results.map((doc) => doc.id)).toEqual(['a', 'b'])
		expect(results[0]!.pageContent).toBe('Backup')
		expect(results[0]!.metadata).toEqual({ distance: 1 })

		await articles.delete(['a'], signal)
		expect((await retriever.invoke('backup', { signal })).map((doc) => doc.id)).toEqual(['b'])
	} finally {
		await sql`DROP TABLE ${sql.identifier(table)}`.signal(AbortSignal.timeout(15_000))
	}
})
