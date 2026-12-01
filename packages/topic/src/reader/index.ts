import type { Driver } from '@ydbjs/core'
import type { TopicPartitionSession } from '../partition-session.js'
import type { TX } from '../tx.js'
import { TopicReader as Reader } from './reader.js'
import type { TopicReaderOptions } from './types.js'

export type { TopicReaderOptions } from './types.js'
export interface TopicReader extends AsyncDisposable, Disposable {
	// Read messages from the topic stream.
	read(options?: {
		limit?: number
		waitMs?: number
		signal?: AbortSignal
	}): AsyncIterable<import('../message.js').TopicMessage[]>
	// Commit offsets for the provided messages.
	commit(
		input: import('../message.js').TopicMessage | import('../message.js').TopicMessage[]
	): Promise<void>
	// Gracefully close the reader.
	close(): Promise<void>
	// Immediately destroy the reader and release all resources.
	destroy(reason?: Error): void
}

export interface TopicTxReader {
	// Read messages from the topic stream within a transaction.
	read(options?: {
		limit?: number
		waitMs?: number
		signal?: AbortSignal
	}): AsyncIterable<import('../message.js').TopicMessage[]>
	// Gracefully close the reader.
	close(): Promise<void>
	// Immediately destroy the reader and release all resources.
	destroy(reason?: Error): void
}

class LegacyReader extends Reader {
	readLegacy: TopicReader['read'] = (options = {}) =>
		this.readLoop(options.limit || Infinity, options.waitMs || 60_000, options.signal, true)
}

function readerOptions(
	options: TopicReaderOptions,
	owned?: WeakSet<TopicPartitionSession>
): TopicReaderOptions {
	let onStart = options.onPartitionSessionStart
	return {
		...options,
		maxBufferBytes: options.maxBufferBytes ?? 4n * 1024n * 1024n,
		async onPartitionSessionStart(session, offset, range) {
			owned?.add(session)
			session.nextCommitStartOffset = offset
			return onStart?.(session, offset, range)
		},
	}
}

export function createTopicReader(driver: Driver, options: TopicReaderOptions): TopicReader {
	let owned = new WeakSet<TopicPartitionSession>()
	let engine = new LegacyReader(driver, readerOptions(options, owned))
	return {
		read: engine.readLegacy,
		commit(input) {
			let messages = Array.isArray(input) ? input : [input]
			for (let message of messages) {
				let session = message.partitionSession.deref()
				if (!session || session.isStopped || !owned.has(session)) {
					throw new Error(
						'Cannot commit a message from another reader or a stopped partition session'
					)
				}
			}
			for (let message of messages) {
				let session = message.partitionSession.deref()
				if (
					session &&
					message.offset !== undefined &&
					message.offset >= session.nextCommitStartOffset
				) {
					session.nextCommitStartOffset = message.offset + 1n
				}
			}
			return engine.commit(input)
		},
		close: engine.close.bind(engine),
		destroy: engine.destroy.bind(engine),
		[Symbol.dispose]: () => engine[Symbol.dispose](),
		[Symbol.asyncDispose]: () => engine[Symbol.asyncDispose](),
	}
}

export function createTopicTxReader(
	tx: TX,
	driver: Driver,
	options: TopicReaderOptions
): TopicTxReader {
	let engine = new LegacyReader(driver, readerOptions(options), { tx })
	return {
		read: engine.readLegacy,
		close: engine.close.bind(engine),
		destroy: engine.destroy.bind(engine),
	}
}
