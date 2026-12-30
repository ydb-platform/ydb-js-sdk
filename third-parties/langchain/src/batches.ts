import type { Document } from '@langchain/core/documents'
import { jsonObject } from '@ydbjs/search'
import {
	fieldBytes,
	float32VectorBytes,
	maxBatchBytes,
	maxVectorDimensions,
} from '@ydbjs/search/interop'

import { YDBVectorStoreArgumentError } from './errors.js'

function snapshot(id: string, { pageContent, metadata = {} }: Document) {
	if (typeof pageContent !== 'string' || !pageContent.isWellFormed()) {
		throw new YDBVectorStoreArgumentError('Expected a Unicode string for pageContent.')
	}

	return { id, document: pageContent, metadata: jsonObject(metadata) }
}

export type DocumentRow = ReturnType<typeof snapshot>

export class DocumentBatches {
	#documents: Document[]
	#ids: string[]
	#batchSize: number
	#offset = 0
	#pending: DocumentRow | undefined

	constructor(documents: Document[], ids: string[], batchSize: number) {
		this.#documents = documents
		this.#ids = ids
		this.#batchSize = batchSize
	}

	next(dimensions: number | undefined) {
		if (this.#offset === this.#ids.length) return

		let offset = this.#offset
		let rows: DocumentRow[] = []
		let bytes = 0

		// Before the first embedding, reserve the largest supported vector. A single
		// row may still fit with a smaller vector, so reject only impossible rows.
		let vectorBytes = float32VectorBytes(dimensions ?? maxVectorDimensions)
		let minVectorBytes = dimensions === undefined ? float32VectorBytes(1) : vectorBytes

		while (this.#offset < this.#ids.length && rows.length < this.#batchSize) {
			let i = this.#offset
			let row = this.#pending ?? snapshot(this.#ids[i]!, this.#documents[i]!)
			let contentBytes =
				fieldBytes(row.id) + fieldBytes(row.document) + fieldBytes(row.metadata.value)

			if (contentBytes + minVectorBytes > maxBatchBytes) {
				throw new RangeError('One document exceeds the 8 MiB Search batch limit')
			}

			if (rows.length && bytes + contentBytes + vectorBytes > maxBatchBytes) {
				this.#pending = row
				break
			}

			rows.push(row)
			bytes += contentBytes + vectorBytes
			this.#pending = undefined
			this.#offset++

			if (bytes >= maxBatchBytes) break
		}

		return { offset, rows }
	}
}
