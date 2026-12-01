import type { Driver } from '@ydbjs/core'
import type { TX } from '../tx.js'
import { WriterEngine } from './writer-engine.js'
import type { TopicWriterOptions } from './types.js'

export class TopicWriter extends WriterEngine {}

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
