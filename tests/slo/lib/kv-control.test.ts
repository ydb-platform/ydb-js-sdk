import { EventEmitter, once } from 'node:events'

import { expect, test } from 'vitest'

import { KvDataMismatch, controlSequence, kvTableName } from './kv-control.ts'

let emptyTable = async () => 0n

test('isolates lifecycle table names and rejects unsafe namespaces', () => {
	expect(kvTableName('current')).not.toBe(kvTableName('baseline'))
	for (let value of [undefined, '', 'a`', '../x']) expect(() => kvTableName(value)).toThrow(Error)
})

test('verifies one acknowledged generation at a time without blocking concurrent writes', async (tc) => {
	let { check: verify } = controlSequence()
	let gate = new EventEmitter()
	let entered = once(gate, 'entered', { signal: tc.signal })
	let first = verify(
		emptyTable,
		() => {
			gate.emit('entered')
			return once(gate, 'release', { signal: tc.signal })
		},
		async (row) => [[Object.values(row)]]
	)
	await entered
	await verify(
		emptyTable,
		async () => {
			throw new Error('overlapping owner')
		},
		async () => []
	)
	gate.emit('release')
	await first
	await verify(
		emptyTable,
		async (row) => {
			expect(row.payload_hash).toBe(2n)
		},
		async (row) => [[Object.values(row)]]
	)
	let cause = new Error('write failed')
	await expect(
		verify(
			emptyTable,
			async () => {
				throw cause
			},
			async () => {
				throw new Error('unpublished read')
			}
		)
	).rejects.toBe(cause)
	await expect(
		verify(
			emptyTable,
			async () => {},
			async () => {
				throw cause
			}
		)
	).rejects.toBe(cause)
})

for (let corrupt of [
	'missing',
	'extra',
	'hash',
	'id',
	'payload_str',
	'payload_double',
	'payload_timestamp',
]) {
	test(`rejects ${corrupt} after a successful write`, async () => {
		await expect(
			controlSequence().check(
				emptyTable,
				async () => {},
				async (row) =>
					corrupt === 'missing'
						? [[]]
						: corrupt === 'extra'
							? [[Object.values(row), Object.values(row)]]
							: [[Object.values({ ...row, [corrupt]: null })]]
			)
		).rejects.toThrow(KvDataMismatch)
	})
}
test('rejects a stale generation independently of payload', async () => {
	await expect(
		controlSequence().check(
			emptyTable,
			async () => {},
			async (row) => [[Object.values({ ...row, payload_hash: 0n })]]
		)
	).rejects.toThrow(KvDataMismatch)
})

test('rejects timestamp corruption below one millisecond', async () => {
	await expect(
		controlSequence().check(
			emptyTable,
			async () => {},
			async (row) => [
				[Object.values({ ...row, payload_timestamp: row.payload_timestamp + 1n })],
			]
		)
	).rejects.toThrow(KvDataMismatch)
})

test('retains the last acknowledged generation after an SDK read error', async () => {
	let control = controlSequence()
	let writes = 0
	let write = async () => {
		writes++
	}
	let outage = new Error('unavailable')
	await expect(
		control.check(emptyTable, write, async () => {
			throw outage
		})
	).rejects.toBe(outage)
	await expect(
		control.check(emptyTable, write, async () => {
			throw outage
		})
	).rejects.toBe(outage)
	expect(writes).toBe(1)
	await expect(control.finish(async (row) => [[Object.values(row)]])).resolves.toBe(true)
})

test('distinguishes an incomplete check from a confirmed mismatch', async () => {
	let control = controlSequence()
	await expect(control.finish(async () => [])).resolves.toBe(false)
	let timeout = new DOMException('deadline', 'TimeoutError')
	await expect(
		control.check(
			emptyTable,
			async () => {},
			async () => {
				throw timeout
			}
		)
	).rejects.toBe(timeout)
	await expect(
		control.finish(async () => {
			throw timeout
		})
	).rejects.toBe(timeout)
	await expect(control.finish(async () => [[]])).rejects.toBeInstanceOf(KvDataMismatch)
})

test('resumes the stored generation and reuses an unacknowledged generation', async () => {
	let control = controlSequence()
	let stored = async () => 20n
	let attempts: bigint[] = []
	let write = async (row: { payload_hash: bigint }) => {
		attempts.push(row.payload_hash)
		if (attempts.length === 1) throw new Error('acknowledgement lost')
	}
	let read = async (row: object) => [[Object.values(row)]]
	await expect(control.check(stored, write, read)).rejects.toThrow('acknowledgement lost')
	await control.check(stored, write, read)
	await control.check(stored, write, read)
	expect(attempts).toEqual([21n, 21n, 22n])
})
