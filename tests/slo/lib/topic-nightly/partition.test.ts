import { expect, test } from 'vitest'

import { Partition, payload } from '../../workloads/topic-nightly/lib/partition.ts'

test('requires a contiguous application sequence even if the server watermark has advanced', () => {
	let p = new Partition('nightly-topic', 1)
	p.confirm(45n)
	p.observe(p.producer, payload(p.producer, 1), 41n)
	expect(p.committed).toBe(1)
	expect(() => p.observe(p.producer, payload(p.producer, 3), 43n)).toThrow('Sequence gap')
})

test('permits redelivery at the same offset across offset gaps and reassignments', () => {
	let p = new Partition('nightly-topic', 2)
	let first = payload(p.producer, 1)
	p.observe(p.producer, first, 41n)
	p.observe(p.producer, payload(p.producer, 2), 42n)
	p.observe(p.producer, payload(p.producer, 3), 67n)
	p.confirm(50n)
	p.observe(p.producer, first, 41n)
	p.confirm(1n)
	expect(p).toMatchObject({
		delivered: 3,
		committed: 2,
		nextOffset: 68n,
		duplicates: 1,
		ranges: 2,
	})
	p.confirm(68n)
	expect(p.committed).toBe(3)
	expect(() => p.observe(p.producer, first, 68n)).toThrow('Duplicate publication')
})

test('checks the partition identity against both the payload and the producer', () => {
	let p = new Partition('nightly-topic', 0)
	let other = 'nightly-topic-1'
	expect(() => p.observe(other, payload(other, 1), 0n)).toThrow('Wrong producer')
	expect(() => p.observe(p.producer, payload(other, 1), 0n)).toThrow('Wrong payload identity')
})
