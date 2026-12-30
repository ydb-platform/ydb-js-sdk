import { expect, test } from 'vitest'

import { bindFilter, bindGroup, memoryCleanup } from './vector-filter.ts'

let fields = ['language', 'source']

test('translates all predicates, preserving nested groups and string contents', () => {
	let values = ['en', 'fr']
	let source = "x' OR 1 = 1 --"

	let apply = bindFilter({
		source,
		$or: [
			{ language: { $in: values } },
			{ $and: [{ language: { $eq: 'ru' } }, { source: { $ne: 'draft' } }] },
		],
		$not: { source: 'archived' },
	})

	values[0] = 'de'

	expect(apply(fields)).toEqual({
		meta_source: source,
		$and: [
			{
				$or: [
					{ meta_language: { in: ['en', 'fr'] } },
					{ $and: [{ meta_language: 'ru' }, { meta_source: { ne: 'draft' } }] },
				],
			},
			{ $not: { meta_source: 'archived' } },
		],
	})
})

test('filters on multiple JSON keys preserve every term alongside required columns', () => {
	let apply = bindFilter({
		source: 'docs',
		thread_id: 'a',
		resource_id: { $in: ['r1', 'r2'] },
		skillScope: { $exists: false },
	})

	expect(apply(fields)).toEqual({
		meta_source: 'docs',
		metadata: { thread_id: 'a', skillScope: { exists: false } },
		$or: [{ metadata: { resource_id: 'r1' } }, { metadata: { resource_id: 'r2' } }],
	})
})

test('multiple JSON alternatives and exclusions keep their own groups', () => {
	let apply = bindFilter({
		thread_id: { $in: ['a', 'b'] },
		message_id: { $in: ['c', 'd'] },
		sourceFile: { $ne: 'ignore' },
		kind: { $ne: 'private' },
	})

	expect(apply(fields)).toEqual({
		$and: [
			{ $or: [{ metadata: { thread_id: 'a' } }, { metadata: { thread_id: 'b' } }] },
			{ $or: [{ metadata: { message_id: 'c' } }, { metadata: { message_id: 'd' } }] },
			{ $not: { metadata: { sourceFile: 'ignore' } } },
			{ $not: { metadata: { kind: 'private' } } },
		],
	})
})

test('a missing key cannot turn a negative deletion filter into a match for every row', () => {
	for (let filter of [
		{ typo: { $ne: 'x' } },
		{ typo: { $exists: false } },
		{ $or: [{ language: 'ru' }, { $not: { $and: [{ typo: { $in: ['a'] } }] } }] },
	]) {
		expect(() => bindFilter(filter, 'delete')(fields)).toThrow(TypeError)
	}

	expect(bindFilter({ language: { $ne: 'en' } }, 'delete')(fields)).toEqual({
		meta_language: { ne: 'en' },
	})
})

test('an unsupported term rejects the entire filter even inside another group', () => {
	for (let invalid of [
		{},
		null,
		undefined,
		[],
		false,

		{ language: ['en'] },
		{ language: { $eq: null } },
		{ language: { $in: [] } },
		{ language: { $in: ['en', 1] } },
		{ language: { $eq: 'en', $ne: 'de' } },
		{ language: { $regex: '.*' } },
		{ language: { $gt: 'en' } },
		{ language: { $not: { $eq: 'en' } } },

		{ language: '\ud800' },
		{ language: 42 },
		{ language: new Date() },

		{ $and: [] },
		{ $or: { language: 'en' } },
		{ $nor: [{ language: 'en' }] },
		{ $or: Array(1) },
		{ $or: Object.assign([{ language: 'en' }], { bad: 'extra' }) },

		{ 'source.id': '1' },
		{ id: { $exists: 'yes' } },
		{ 'source` = 1 --': 'x' },
		JSON.parse('{"__proto__":"bad"}'),
	]) {
		expect(() =>
			bindFilter({ source: 'manual', $or: [{ language: 'en' }, invalid] })(fields)
		).toThrow(TypeError)
	}
})

test('empty or partial equality groups cannot widen a replacement', () => {
	expect(bindGroup({ source: 'manual', language: { $eq: 'en' } })(fields)).toEqual({
		meta_source: 'manual',
		meta_language: 'en',
	})

	for (let invalid of [
		{},
		null,
		undefined,
		{ source: 'manual', language: { $in: ['en'] } },

		{ source: 'manual', language: { $ne: 'en' } },
		{ source: 'manual', language: undefined },
		{ source: 'manual', $or: [{ language: 'en' }] },
		{ source: 'manual', undeclared: 'en' },

		{ source: 'manual', [Symbol('hidden')]: 'en' },
		Object.defineProperty({ source: 'manual' }, 'language', { value: 'en' }),
		Object.create({ language: 'en' }),
	]) {
		expect(() => bindGroup(invalid)(fields)).toThrow(TypeError)
	}
})

test('rejects cyclic groups and repeated branches that would expand exponentially', () => {
	let recursive: Record<string, unknown> = {}
	recursive['$not'] = recursive
	expect(() => bindFilter(recursive)(fields)).toThrow(/32 nested/)

	let branch: unknown = { language: 'ru' }
	for (let i = 0; i < 16; i++) {
		branch = { $or: [branch, branch] }
	}

	expect(() => bindFilter(branch)(fields)).toThrow(/4096 nodes/)
})

test('only exact Memory cleanup requests can select paged deletion', () => {
	let batch = ['one', 'two']
	let messages = { message_id: { $in: batch } }
	let thread = { thread_id: 'thread' }
	let cleanup = memoryCleanup('memory_messages_2', messages)

	batch[0] = 'later'
	expect(cleanup?.dimension).toBe(2)
	expect(cleanup?.bind(['message_id'])).toEqual({ meta_message_id: { in: ['one', 'two'] } })
	expect(memoryCleanup('memory_messages', thread)?.dimension).toBe(1536)
	expect(memoryCleanup('memory_observations_2', thread)?.dimension).toBe(2)

	for (let name of [
		'docs',
		'memory_messages_backup',
		'memory_messages_02',
		'memory_observations',
		'memory_messages_1536',
	]) {
		expect(memoryCleanup(name, thread)).toBeUndefined()
	}

	expect(memoryCleanup('memory_observations_2', messages)).toBeUndefined()
	for (let filter of [
		{ message_id: 'one' },
		{ message_id: { $ne: 'one' } },
		{ thread_id: { $eq: 'thread' } },
		{ thread_id: '' },
		{ resource_id: 'user' },
		{ ...thread, ...messages },
		{ $or: [thread, messages] },
	]) {
		expect(memoryCleanup('memory_messages_2', filter)).toBeUndefined()
	}
})
