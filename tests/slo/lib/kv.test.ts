import { expect, test } from 'vitest'

import { kvTableName } from './kv.ts'

test('isolates lifecycle table names and rejects unsafe namespaces', () => {
	expect(kvTableName('current')).not.toBe(kvTableName('baseline'))

	for (let value of [undefined, '', 'a`', '../x']) {
		expect(() => kvTableName(value)).toThrow(Error)
	}
})
