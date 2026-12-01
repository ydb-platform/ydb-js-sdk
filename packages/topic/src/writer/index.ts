import type { Driver } from '@ydbjs/core'
import type { TX } from '../tx.js'
import { LegacyWriter } from './legacy.js'
import type { TopicTxWriter, TopicWriter, TopicWriterOptions } from './legacy-options.js'

export type { TopicWriter, TopicTxWriter, TopicWriterOptions } from './legacy-options.js'

export function createTopicWriter(driver: Driver, options: TopicWriterOptions): TopicWriter {
	let writer = new LegacyWriter(
		driver,
		{ ...options, flushIntervalMs: options.flushIntervalMs ?? 10 },
		options.retryConfig
	)
	let flushing = 0
	return {
		write(payload, extra) {
			if (flushing) throw new Error('Writer is flushing, cannot write messages during flush')
			writer.write(payload, extra)
			return extra?.seqNo ?? (writer.isSessionInitialized ? writer.lastAdmission : 1n)
		},
		async flush(signal?: AbortSignal) {
			if (!writer.pending && !writer.stopped) {
				signal?.throwIfAborted()
				return writer.isSessionInitialized ? writer.lastAdmission : undefined
			}
			flushing++
			try {
				return await writer.flush(signal)
			} finally {
				flushing--
			}
		},
		close: writer.close.bind(writer),
		destroy: writer.destroy.bind(writer),
		async [Symbol.asyncDispose]() {
			try {
				await writer.close()
			} catch {
				writer.destroy()
			}
		},
	}
}

export function createTopicTxWriter(
	tx: TX,
	driver: Driver,
	options: TopicWriterOptions
): TopicTxWriter {
	let { write, flush, close, destroy } = createTopicWriter(driver, { ...options, tx })
	return { write, flush, close, destroy }
}
