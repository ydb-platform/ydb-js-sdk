import { timestampDate } from '@bufbuild/protobuf/wkt'
import { Codec } from '@ydbjs/api/topic'

import { type CodecMap, getCodec } from '../codec.js'
import { TopicMessage } from '../message.js'
import type { TopicPartitionSession } from '../partition-session.js'
import { type OffsetRange, type ReaderMessage, mergeRanges, partitionKey } from './reader-state.js'

// Pure facade helpers — no instance state, no I/O. Extracted from TopicReader so the
// wire→user mapping, commit-range building and tx offset accounting are directly
// unit-testable without a fake driver.

export type TxReadOffsets = {
	session: TopicPartitionSession
	ranges: OffsetRange[]
}

export type TxReadOffsetUpdate = {
	partitionSession: TopicPartitionSession
	offsetRange: { firstOffset: bigint; lastOffset: bigint }
}

export let decodePayload = function decodePayload(
	codecs: CodecMap,
	session: TopicPartitionSession,
	message: ReaderMessage
): Uint8Array {
	// UNSPECIFIED means "no codec recorded" — the payload is raw bytes (the current
	// server normalizes missing codecs to RAW before delivery; older ones could
	// leave it unset). Decompressing would corrupt it; erroring would kill the
	// reader over absent metadata.
	if (message.codec === Codec.UNSPECIFIED) {
		return message.data
	}
	try {
		let codec = codecs.get(message.codec) ?? getCodec(message.codec as Codec)
		return codec.decompress(message.data)
	} catch (error) {
		// Terminal by design: the protocol has no way to refuse a single partition,
		// and skipping silently would be data loss. Make the error actionable.
		throw new Error(
			`Cannot decode message at offset ${message.offset} of partition ${session.partitionId} (${session.topicPath}): codec ${message.codec} — register it in codecMap`,
			{ cause: error }
		)
	}
}

export let toTopicMessage = function toTopicMessage(
	codecs: CodecMap,
	session: TopicPartitionSession,
	message: ReaderMessage
): TopicMessage {
	return new TopicMessage({
		partitionSession: session,
		producer: message.producer,
		payload: decodePayload(codecs, session, message),
		codec: message.codec as Codec,
		seqNo: message.seqNo,
		offset: message.offset,
		uncompressedSize: message.uncompressedSize,
		commitRangeStart: message.commitRangeStart,
		...(message.createdAt && { createdAt: timestampDate(message.createdAt).getTime() }),
		...(message.writtenAt && { writtenAt: timestampDate(message.writtenAt).getTime() }),
		...(message.metadataItems.length > 0 && {
			metadataItems: Object.fromEntries(
				message.metadataItems.map((item) => [item.key, item.value])
			),
		}),
	})
}

export type CommitMessage = Pick<TopicMessage, 'partitionSession' | 'offset' | 'commitRangeStart'>

// Group commit input by the stable partitionKey — partition ids alone collide across
// the topics of a multi-topic reader. Each message acknowledges its own stitched
// range: the offset itself plus the server-side hole immediately preceding it — never
// other delivered messages (the server commits gap-free ACKED intervals only). The
// per-partition ranges come back merged, ready for the wire.
export let buildCommitRanges = function buildCommitRanges(
	messages: CommitMessage[],
	isOwned: (session: TopicPartitionSession) => boolean
): Map<string, OffsetRange[]> {
	let byPartition = new Map<string, OffsetRange[]>()

	for (let message of messages) {
		let session = message.partitionSession.deref()
		if (!session || session.isStopped) {
			throw new Error('Cannot commit a message from a stopped or expired partition session')
		}
		// Ownership: a message from another reader would be committed against this
		// reader's consumer and anchor — silently corrupting both consumers' progress.
		if (!isOwned(session)) {
			throw new Error(
				`Cannot commit a message from a foreign reader's partition session (partition ${session.partitionId} of ${session.topicPath})`
			)
		}
		if (message.offset === undefined) {
			throw new Error('Cannot commit a message without an offset')
		}
		let key = partitionKey(session.topicPath, session.partitionId)
		let ranges = byPartition.get(key)
		let range = { start: message.commitRangeStart, end: message.offset + 1n }
		if (ranges === undefined) {
			byPartition.set(key, [range])
		} else {
			ranges.push(range)
		}
	}

	for (let [key, ranges] of byPartition) {
		byPartition.set(key, mergeRanges(ranges))
	}
	return byPartition
}

// A partition grant may be replaced during the transaction. Only ranges actually
// delivered to this consumer can be joined across grants.
export function growTxOffsets(
	offsets: Map<string, TxReadOffsets> | undefined,
	messages: TopicMessage[]
): void {
	if (!offsets) return
	for (let message of messages) {
		let session = message.partitionSession.deref()!
		let key = partitionKey(session.topicPath, session.partitionId)
		let entry = offsets.get(key)
		let offset = message.offset!
		// Once delivery has started, a later message cannot cover an intervening
		// gap unless the partition's retention floor accounts for the missing prefix.
		let start =
			!entry || offset === session.partitionOffsets.start ? message.commitRangeStart : offset
		let end = offset + 1n
		if (!entry) {
			offsets.set(key, { session, ranges: [{ start, end }] })
			continue
		}
		let last = entry.ranges[entry.ranges.length - 1]!
		if (start >= last.start && start <= last.end) {
			if (end > last.end) last.end = end
		} else if (start > last.end) {
			entry.ranges.push({ start, end })
		} else {
			entry.ranges = mergeRanges([...entry.ranges, { start, end }])
		}
	}
}

export function txOffsetUpdates(offsets?: Map<string, TxReadOffsets>): TxReadOffsetUpdate[] {
	let updates: TxReadOffsetUpdate[] = []
	if (!offsets) return updates
	for (let { session, ranges } of offsets.values()) {
		if (ranges.length !== 1) {
			throw new Error(
				`Cannot commit non-contiguous offsets for ${session.topicPath} partition ${session.partitionId}`
			)
		}
		let range = ranges[0]!
		updates.push({
			partitionSession: session,
			offsetRange: { firstOffset: range.start, lastOffset: range.end - 1n },
		})
	}
	return updates
}
