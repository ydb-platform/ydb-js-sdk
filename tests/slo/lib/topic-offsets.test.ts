import { create } from '@bufbuild/protobuf'
import { DescribeConsumerResultSchema } from '@ydbjs/api/topic'
import { expect, test } from 'vitest'

import { pendingCommit, readLag } from './topic-offsets.ts'

test('reports an unread tail, including an entirely unread partition, as lag', () => {
	let delivered = new Map([['w-0', 99n]])
	expect(readLag([100n, 20n], delivered)).toBe(21n)
})

test('one producer cannot cover excess deliveries from another', () => {
	let delivered = new Map([
		['w-0', 101n],
		['w-1', 99n],
	])
	expect(() => readLag([100n, 100n], delivered)).toThrow('Partition 0')
})

test('checks only committed partitions by id, independently of message count', () => {
	let stats = create(DescribeConsumerResultSchema, {
		partitions: [{ partitionId: 1n, partitionConsumerStats: { committedOffset: 21n } }],
	})
	expect(pendingCommit([undefined, 21n], stats)).toBeUndefined()
	expect(pendingCommit([1n, 21n], stats)).toContain('Partition 0')
	expect(pendingCommit([undefined, 22n], stats)).toContain('Partition 1')
	expect(pendingCommit([undefined, 20n], stats)).toContain('Partition 1')
})
