import { expect, test } from 'vitest'

import { createReaderCtx, partitionKey, readerTransition } from './reader-state.ts'

test('subtracts sparse pending coverage without revisiting its prefix for each new range', () => {
	let count = 512
	let ctx = createReaderCtx({ maxBufferBytes: 1024n })
	let runtime = {
		state: 'ready' as const,
		signal: new AbortController().signal,
		emit() {},
		dispatch() {},
	}
	readerTransition(
		ctx,
		{
			type: 'reader.stream.start_partition',
			path: '/topic',
			partitionId: 0n,
			partitionSessionId: 1n,
			committedOffset: 0n,
			partitionOffsets: { start: 0n, end: BigInt(count * 4) },
		},
		runtime
	)
	let key = partitionKey('/topic', 0n)
	let entry = ctx.partitions.get(key)!
	entry.ackPending = false
	let reads = 0
	entry.pendingRanges = Array.from({ length: count }, (_, i) => ({
		start: BigInt(4 * i),
		get end() {
			reads++
			return BigInt(4 * i + 1)
		},
	}))
	let ranges = Array.from({ length: count }, (_, i) => ({
		start: BigInt(4 * i + 1),
		end: BigInt(4 * i + 2),
	}))
	let result = readerTransition(
		ctx,
		{ type: 'reader.commit', partitionKey: key, ranges, waiterId: 1 },
		runtime
	)
	let commit = result?.effects?.find((effect) => effect.type === 'reader.effect.send.commit')
	expect(commit?.ranges).toEqual(ranges)
	expect(entry.pendingRanges).toHaveLength(count)
	expect(reads).toBeLessThan(12 * count)
})
