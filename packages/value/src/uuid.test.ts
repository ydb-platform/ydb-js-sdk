import { expect, test } from 'vitest'

import { bigIntsFromUuid, uuidFromBigInts } from './uuid.js'
import { Uuid } from './primitive.js'

test('encodes UUID fields in YDB byte order', () => {
	let uuid = '123e4567-e89b-12d3-a456-426614174000'
	let { low128, high128 } = bigIntsFromUuid(uuid)

	expect(low128).toBe(0x12d3e89b123e4567n)
	expect(high128).toBe(0x00401714664256a4n)
	expect(uuidFromBigInts(low128, high128)).toBe(uuid)
})

test('accepts dashed and compact UUIDs in either case', () => {
	let id = '8803133e-dfc3-4f20-a1b0-cf7260610001'
	let expected = new Uuid(id).encode()

	for (let text of [id.toUpperCase(), '8803133eDFC34f20A1B0cf7260610001']) {
		let uuid = new Uuid(text)
		expect(uuid.encode()).toEqual(expected)
		expect(uuid.toString()).toBe(id)
	}
})

test('rejects malformed UUID text before encoding', () => {
	let id = '8803133e-dfc3-4f20-a1b0-cf7260610001'

	for (let text of [
		id + '-typo',
		id + 'f',
		id + 'ff',
		id + '\n',
		id.slice(1),
		id.replace('e-', '-e'),
		id.replace('-', ''),
		id.replace('e', 'g'),
		id.replaceAll('-', '') + 'f',
	]) {
		expect(() => new Uuid(text), text).toThrow(TypeError)
		expect(() => bigIntsFromUuid(text), text).toThrow(TypeError)
	}

	expect(() => new Uuid([id] as never)).toThrow(/UUID/)
})
