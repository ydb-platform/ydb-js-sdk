import { randomUUID } from 'node:crypto'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, inject, test, vi } from 'vitest'

import { YDBVectorStore } from '../src/index.ts'

test.for(['known dimension', 'inferred dimension', 'precomputed vectors'] as const)(
	'splits a write by bytes and preserves document order with %s',
	async (mode, { signal }) => {
		using driver = new Driver(inject('connectionString'))
		await using sql = query(driver)
		let table = 'lc_batches_' + randomUUID().replaceAll('-', '')

		// With 250 KiB per document only the packed vectors push this batch past 8 MiB.
		// With 256 KiB the metadata alone exceeds the budget before the dimension is known.
		let inferred = mode === 'inferred dimension'
		let payloadBytes = (inferred ? 256 : 250) * 1024
		let payload = 'я'.repeat(payloadBytes / 2)
		let documents = Array.from({ length: 32 }, (_, i) => ({
			id: String(i).padStart(2, '0'),
			pageContent: String(i + 1),
			metadata: { tag: 'tag-' + i, payload },
		}))

		let dimensions = 3072
		let vector = (text: string) => Array<number>(dimensions).fill(Number(text))
		let embedDocuments = vi.fn(async (texts: string[]) => texts.map(vector))
		let embeddings = { embedDocuments, embedQuery: async (text: string) => vector(text) }
		let index = inferred
			? {}
			: { indexEnabled: true as const, indexVectorDimension: dimensions }

		await using store = new YDBVectorStore(embeddings, { sql, table, ...index })

		try {
			let texts = documents.map((doc) => doc.pageContent)
			let ids =
				mode === 'precomputed vectors'
					? await store.addVectors(texts.map(vector), documents, { signal })
					: await store.addDocuments(documents, { signal })

			expect(ids).toEqual(documents.map((doc) => doc.id))

			let requests = embedDocuments.mock.calls.map(([batch]) => batch)
			expect(requests.flat()).toEqual(mode === 'precomputed vectors' ? [] : texts)
			expect(requests.every((batch) => batch.length < texts.length)).toBe(true)

			type Row = { id: string; document: string; tag: string; embedding: Uint8Array }
			let [rows] = await sql<[Row]>`
				SELECT id, document, JSON_VALUE(metadata, '$.tag') AS tag, embedding
				FROM ${sql.identifier(table)} ORDER BY id
			`.signal(signal)

			expect(rows).toHaveLength(documents.length)
			for (let [i, row] of rows.entries()) {
				let doc = documents[i]!
				expect(row.id).toBe(doc.id)
				expect(row.document).toBe(doc.pageContent)
				expect(row.tag).toBe(doc.metadata.tag)
				expect(Float32Vector.fromBytes(row.embedding).toTypedArray()[0]).toBe(
					Number(doc.pageContent)
				)
			}
		} finally {
			await store.drop({ signal: AbortSignal.timeout(15_000) })
		}
	}
)
