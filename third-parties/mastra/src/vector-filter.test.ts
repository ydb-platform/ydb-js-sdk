import { expect, test } from 'vitest'

import { equalityGroup, translateFilter } from './vector-filter.ts'

let fields = ['language', 'source']

test('translates all predicates, preserving nested groups and string contents', () => {
	let values = ['en', 'fr']
	let source = "x' OR 1 = 1 --"

	let translated = translateFilter(
		{
			source,
			$or: [
				{ language: { $in: values } },
				{ $and: [{ language: { $eq: 'ru' } }, { source: { $ne: 'draft' } }] },
			],
			$not: { source: 'archived' },
		},
		fields
	)

	values[0] = 'de'

	expect(translated).toEqual({
		meta_source: source,
		$or: [
			{ meta_language: { in: ['en', 'fr'] } },
			{ $and: [{ meta_language: 'ru' }, { meta_source: { ne: 'draft' } }] },
		],
		$not: { meta_source: 'archived' },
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
		{ id: 'key' },
		{ 'source` = 1 --': 'x' },
		JSON.parse('{"__proto__":"bad"}'),
	]) {
		expect(() =>
			translateFilter({ source: 'manual', $or: [{ language: 'en' }, invalid] }, fields)
		).toThrow(TypeError)
	}
})

test('empty or partial equality groups cannot widen a replacement', () => {
	expect(equalityGroup({ source: 'manual', language: { $eq: 'en' } }, fields)).toEqual({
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
		expect(() => equalityGroup(invalid, fields)).toThrow(TypeError)
	}
})

test('rejects cyclic groups and repeated branches that would expand exponentially', () => {
	let recursive: Record<string, unknown> = {}
	recursive['$not'] = recursive
	expect(() => translateFilter(recursive, fields)).toThrow(/32 nested/)

	let branch: unknown = { language: 'ru' }
	for (let i = 0; i < 16; i++) {
		branch = { $or: [branch, branch] }
	}

	expect(() => translateFilter(branch, fields)).toThrow(/4096 nodes/)
})
