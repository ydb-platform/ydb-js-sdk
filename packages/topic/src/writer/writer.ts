import type { Driver } from '@ydbjs/core'
import type { TX } from '../tx.js'
import { WriterWithStats } from './writer-progress.js'
import type { TopicWriterOptions } from './types.js'

export interface Writer2Options extends Omit<TopicWriterOptions, 'producer'> {
	producerId: string
	garbageCollection?: { maxGarbageCount?: number; maxGarbageSize?: bigint; forceGC?: boolean }
}

export class TopicWriter extends WriterWithStats {
	constructor(driver: Driver, options: TopicWriterOptions | Writer2Options) {
		if ('producerId' in options) {
			let { producerId, garbageCollection, ...rest } = options
			if ((garbageCollection?.maxGarbageCount ?? 1000) <= 0)
				throw new RangeError('garbageCollection.maxGarbageCount must be positive')
			if ((garbageCollection?.maxGarbageSize ?? 100n * 1024n * 1024n) < 0n)
				throw new RangeError('garbageCollection.maxGarbageSize must be non-negative')
			super(driver, { ...rest, producer: producerId }, { softBufferLimit: true })
		} else {
			super(driver, options)
		}
	}
}

export function createTopicWriter(driver: Driver, options: TopicWriterOptions): TopicWriter {
	// The constructor validates options, fills the producer id, and wires the tx
	// lifecycle when options.tx is set.
	return new TopicWriter(driver, options)
}

// Transaction writer: writes are tagged with the tx and the tx commit waits for
// the buffered writes to flush (rollback/close drops them).
export function createTopicTxWriter(
	tx: TX,
	driver: Driver,
	options: Omit<TopicWriterOptions, 'tx'>
): TopicWriter {
	return createTopicWriter(driver, { ...options, tx })
}
