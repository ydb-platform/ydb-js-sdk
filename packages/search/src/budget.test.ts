import { expect, test } from 'vitest'
import { Float32Vector } from '@ydbjs/value/vector'

import { fieldBytes, float32VectorBytes, maxVectorDimensions } from './interop.ts'

test('embedding estimates match packed Float32 fields including the format marker', () => {
	for (let dimensions of [1, 3072, maxVectorDimensions]) {
		let vector = new Float32Vector(new Float32Array(dimensions))
		expect(float32VectorBytes(dimensions)).toBe(fieldBytes(vector.value))
	}

	expect(() => float32VectorBytes(0)).toThrow(RangeError)
	expect(() => float32VectorBytes(maxVectorDimensions + 1)).toThrow(RangeError)
})

test('the write budget charges strings by their UTF-8 byte length', () => {
	let text = 'Поиск'
	expect(fieldBytes(text)).toBe(fieldBytes(Buffer.from(text)))
})
