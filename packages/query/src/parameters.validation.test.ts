import { runInNewContext } from 'node:vm'
import { WireType } from '@bufbuild/protobuf/wire'
import { Bytes } from '@ydbjs/value/primitive'
import { expect, test } from 'vitest'

import { encodeParameters } from './parameters.ts'

test('parameter validation borrows frozen wire messages and foreign-realm byte views', () => {
	let bytes = runInNewContext('Uint8Array.of(0, 1, 2, 3).subarray(1, 3)') as Uint8Array
	let input = new Bytes(bytes)
	let type = input.type.encode()
	let wire = input.encode()
	let field = { no: 1000, wireType: WireType.Varint, data: Uint8Array.of(7) }

	type.$unknown = [field]
	wire.$unknown = [field]
	Object.freeze(field)
	Object.freeze(type.$unknown)
	Object.freeze(wire.$unknown)
	Object.freeze(type.type)
	Object.freeze(type)
	Object.freeze(wire.value)
	Object.freeze(wire.items)
	Object.freeze(wire.pairs)
	Object.freeze(wire)

	let parameter = encodeParameters({ input }).$input!

	expect(parameter.type).toBe(type)
	expect(parameter.value).toBe(wire)
	expect(parameter.value!.value.case === 'bytesValue' && parameter.value!.value.value).toBe(bytes)
	expect(parameter.type!.$unknown![0]).toBe(field)
	expect(parameter.value!.$unknown![0]).toBe(field)
})
