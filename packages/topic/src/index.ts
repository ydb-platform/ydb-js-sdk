import { Driver } from '@ydbjs/core'

import {
	type TopicReader,
	type TopicReaderOptions,
	type TopicTxReader,
	createTopicReader,
	createTopicTxReader,
} from './reader/index.js'
import type { TX } from './tx.js'
import {
	type TopicWriter,
	type TopicWriterOptions,
	createTopicTxWriter,
	createTopicWriter,
} from './writer/index.js'

export interface TopicClient {
	createReader(options: TopicReaderOptions): TopicReader
	createTxReader(tx: TX, options: TopicReaderOptions): TopicTxReader
	createWriter(options: TopicWriterOptions): TopicWriter
	createTxWriter(tx: TX, options: Omit<TopicWriterOptions, 'tx'>): TopicWriter
}

export function topic(driver: Driver): TopicClient {
	return {
		createReader(options) {
			return createTopicReader(driver, options)
		},
		createTxReader(tx, options) {
			return createTopicTxReader(tx, driver, options)
		},
		createWriter(options) {
			return createTopicWriter(driver, options)
		},
		createTxWriter(tx, options) {
			return createTopicTxWriter(tx, driver, options)
		},
	}
}

export { TopicWriter } from './writer/writer.js'
