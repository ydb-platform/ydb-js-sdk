import type { Driver } from '@ydbjs/core'
import type { TopicMessage } from '../message.js'
import type { CommitMessage } from './reader-internals.js'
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
	readLegacy: TopicReader['read'] = ({ limit, waitMs, signal } = {}) =>
		this.readLoop(
			limit === 0 || limit === Infinity ? undefined : limit,
			waitMs === 0 ? 60_000 : (waitMs ?? 60_000),
			signal,
			true
		)

	override commit(input: TopicMessage | TopicMessage[]): Promise<void> {
		let messages = Array.isArray(input) ? input : [input]
		let ends = new Map<TopicPartitionSession, bigint>()
		let commits: CommitMessage[] = []
		for (let message of messages) {
			let session = message.partitionSession.deref()
			if (!session || session.isStopped || !this.ownsSession(session)) {
				throw new Error(
					'Cannot commit a message from another reader or a stopped partition session'
				)
			}
			let offset = message.offset
			if (offset === undefined) throw new Error('Cannot commit a message without an offset')
			let previousEnd = ends.get(session)
			if (previousEnd !== undefined && offset < previousEnd) {
				throw new Error(
					`Out-of-order or duplicate offset ${offset} for partition session ${session.partitionSessionId}`
				)
			}
			// Only the first supplied message per partition extends the v6 cursor.
			// Capture its range before the shared engine batches independent calls.
			let start =
				previousEnd === undefined && session.nextCommitStartOffset <= offset
					? session.nextCommitStartOffset
					: message.commitRangeStart
			commits.push(
				start === message.commitRangeStart
					? message
					: {
							partitionSession: message.partitionSession,
							offset,
							commitRangeStart: start,
						}
			)
			ends.set(session, offset + 1n)
		}
		let pending = this.enqueueCommit(commits)
		for (let [session, end] of ends) {
			if (end > session.nextCommitStartOffset) session.nextCommitStartOffset = end
		}
		return pending
	}
}

function readerOptions(options: TopicReaderOptions): TopicReaderOptions {
	let onStart = options.onPartitionSessionStart
	return {
		...options,
		maxBufferBytes: options.maxBufferBytes ?? 4n * 1024n * 1024n,
		async onPartitionSessionStart(session, offset, range) {
			session.nextCommitStartOffset = offset
			let overrides = await onStart?.(session, offset, range)
			if (
				overrides?.readOffset !== undefined &&
				overrides.readOffset > session.nextCommitStartOffset
			) {
				session.nextCommitStartOffset = overrides.readOffset
			}
			return overrides
		},
	}
}

export function createTopicReader(driver: Driver, options: TopicReaderOptions): TopicReader {
	let engine = new LegacyReader(driver, readerOptions(options))
	return {
		read: engine.readLegacy,
		commit: engine.commit.bind(engine),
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
