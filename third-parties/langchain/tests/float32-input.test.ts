import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Document } from '@langchain/core/documents'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { expect, inject, test } from 'vitest'

import { YDBVectorStore } from '../src/index.ts'

test('stores a Float32Array view in the legacy KNN wire format and searches with it', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await driver.ready(signal)
	await using sql = query(driver)
	let table = 'lc_float32_' + crypto.randomUUID().replaceAll('-', '')
	await using store = new YDBVectorStore(new FakeEmbeddings(), { driver, table })
	let coordinates = new Float32Array([777, 1.5, -2.25, 888]).subarray(1, 3)
	try {
		await store.addVectors(
			[coordinates],
			[
				new Document({
					id: 'one',
					pageContent: 'float view',
					metadata: { origin: 'initial' },
				}),
			]
		)
		let [rows] = await sql<
			[{ embedding: Uint8Array }]
		>`SELECT embedding FROM ${sql.identifier(table)}`.signal(signal)
		expect(Array.from(rows[0]!.embedding)).toEqual([0, 0, 192, 63, 0, 0, 16, 192, 1])
		let filter = { origin: 'initial' }
		let search = store.similaritySearchVectorWithScore(coordinates, 1, filter)
		filter.origin = 'changed'
		coordinates.set([-1.5, 2.25])
		let matches = await search
		expect(matches.map(([doc]) => doc.id)).toEqual(['one'])
		expect(matches[0]![1]).toBeCloseTo(1)
	} finally {
		await store.drop()
	}
})
