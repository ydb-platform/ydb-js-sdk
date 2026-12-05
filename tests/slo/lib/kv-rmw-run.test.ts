import { expect, test } from 'vitest'

import { RmwIntegrityError, type RmwOperation } from './kv-rmw.ts'
import { rmwParameters, runRmw } from './kv-rmw-run.ts'

let generation = 'test_generation'

test('stops admission on planned shutdown but settles admitted operations before reading', async () => {
	let ctrl = new AbortController()
	let entered = Promise.withResolvers<void>()
	let settle = Promise.withResolvers<void>()
	let readStarted = false
	let admitted: RmwOperation[] = []
	let run = runRmw({
		generation,
		counterCount: 1,
		rps: 0,
		concurrency: 1,
		signal: ctrl.signal,
		adapter: {
			async apply(op) {
				admitted.push(op)
				entered.resolve()
				await settle.promise
			},
			async read() {
				readStarted = true
				return {
					counters: [{ counter_id: 0n, generation, value: 1n, version: 1n }],
					ledger: admitted,
				}
			},
		},
	})
	await entered.promise
	ctrl.abort()
	expect(readStarted).toBe(false)
	settle.resolve()
	await expect(run).resolves.toMatchObject({
		confirmed: 1,
		unconfirmed: 0,
	})
	expect(admitted).toHaveLength(1)
	expect(readStarted).toBe(true)
})

test('preserves an observed mismatch when the final snapshot is unavailable', async () => {
	let ctrl = new AbortController()
	let entered = Promise.withResolvers<void>()
	let settle = Promise.withResolvers<void>()
	let original = new RmwIntegrityError('observed conflicting ledger row')
	let diagnostics = new Error('independent read unavailable')
	let observed: unknown
	let run = runRmw({
		generation,
		counterCount: 1,
		rps: 0,
		concurrency: 1,
		signal: ctrl.signal,
		onDiagnosticsError: (error) => {
			observed = error
		},
		adapter: {
			async apply() {
				entered.resolve()
				await settle.promise
				throw original
			},
			async read() {
				throw diagnostics
			},
		},
	})
	await entered.promise
	ctrl.abort()
	settle.resolve()
	await expect(run).rejects.toBe(original)
	expect(observed).toBe(diagnostics)
})

test('stops admission after failure and waits for every other admitted operation', async () => {
	let ctrl = new AbortController()
	let bothEntered = Promise.withResolvers<void>()
	let first = Promise.withResolvers<void>()
	let second = Promise.withResolvers<void>()
	let failureLatched = Promise.withResolvers<void>()
	let original = new RmwIntegrityError('wrong generation')
	let admitted: RmwOperation[] = []
	let secondSettled = false
	let run = runRmw({
		generation,
		counterCount: 1,
		rps: 0,
		concurrency: 2,
		signal: ctrl.signal,
		onFailure: () => failureLatched.resolve(),
		adapter: {
			async apply(op) {
				admitted.push(op)
				if (admitted.length === 1) await first.promise
				else {
					bothEntered.resolve()
					await second.promise
					secondSettled = true
				}
			},
			async read() {
				expect(secondSettled).toBe(true)
				return {
					counters: [{ counter_id: 0n, generation, value: 2n, version: 2n }],
					ledger: admitted,
				}
			},
		},
	})
	await bothEntered.promise
	first.reject(original)
	await failureLatched.promise
	second.resolve()
	await expect(run).rejects.toBe(original)
	expect(admitted).toHaveLength(2)
})

let singleCounter = { generation, counterCount: 1, rps: 0, concurrency: 1 }

test('continues past unconfirmed operations and verifies only their actual effects', async () => {
	let ctrl = new AbortController()
	let calls = 0
	let ledger: RmwOperation[] = []
	let result = await runRmw({
		...singleCounter,
		signal: ctrl.signal,
		adapter: {
			async apply(op) {
				calls++
				if (calls === 1) throw new DOMException('deadline', 'TimeoutError')
				ledger.push(op)
				if (calls === 2) throw new Error('commit reply unavailable')
				ctrl.abort()
			},
			async read() {
				return {
					ledger,
					counters: [{ counter_id: 0n, generation, value: 2n, version: 2n }],
				}
			},
		},
	})
	expect(calls).toBe(3)
	expect(result).toMatchObject({ confirmed: 1, unconfirmed: 2 })
})

test('reconciles an admitted run when all operations failed before shutdown', async () => {
	let ctrl = new AbortController()
	let result = await runRmw({
		...singleCounter,
		rps: 1,
		signal: ctrl.signal,
		adapter: {
			async apply() {
				setImmediate(() => ctrl.abort())
				throw new Error('unavailable')
			},
			async read() {
				return {
					ledger: [],
					counters: [{ counter_id: 0n, generation, value: 0n, version: 0n }],
				}
			},
		},
	})
	expect(result).toMatchObject({ confirmed: 0, unconfirmed: 1 })
})

function loseReplyDuringDrain(snapshot: 'applied' | 'absent' | 'wrong counter') {
	let ctrl = new AbortController()
	let ledger: RmwOperation[] = []
	return runRmw({
		...singleCounter,
		signal: ctrl.signal,
		adapter: {
			async apply(operation) {
				if (ledger.length === 0) {
					ledger.push(operation)
					return
				}
				ctrl.abort()
				if (snapshot === 'applied') ledger.push(operation)
				throw new DOMException('transaction deadline', 'TimeoutError')
			},
			async read() {
				let value = BigInt(ledger.length)
				return {
					ledger,
					counters: [
						{
							counter_id: 0n,
							generation,
							value: snapshot === 'wrong counter' ? value + 1n : value,
							version: value,
						},
					],
				}
			},
		},
	})
}

test('reconciles a lost reply during drain when the snapshot proves its effect', async () => {
	await expect(loseReplyDuringDrain('applied')).resolves.toMatchObject({
		confirmed: 1,
		unconfirmed: 1,
	})
})

test('reports incomplete verification when a draining operation has no reply or ledger entry', async () => {
	let result = loseReplyDuringDrain('absent')
	await expect(result).rejects.toThrow(/^KV RMW could not verify draining operation /)
	await expect(result).rejects.not.toBeInstanceOf(RmwIntegrityError)
})

test('prefers a proven counter mismatch over an unconfirmed draining operation', async () => {
	await expect(loseReplyDuringDrain('wrong counter')).rejects.toBeInstanceOf(RmwIntegrityError)
})

test('an unavailable final snapshot cannot verify unconfirmed operations', async () => {
	let ctrl = new AbortController()
	let deadline = new DOMException('snapshot deadline', 'TimeoutError')
	await expect(
		runRmw({
			...singleCounter,
			signal: ctrl.signal,
			adapter: {
				async apply() {
					ctrl.abort()
					throw new Error('transaction result unavailable')
				},
				async read() {
					throw deadline
				},
			},
		})
	).rejects.toBe(deadline)
})

test('rejects invalid RMW admission parameters', () => {
	for (let params of [
		{ counters: '0' },
		{ concurrency: '-1' },
		{ timeout: 'NaN' },
		{ rps: '-1' },
	]) {
		expect(() => rmwParameters(params)).toThrow('KV RMW')
	}
})

test('rejects a run that ended before exercising a transaction', async () => {
	await expect(
		runRmw({
			generation,
			counterCount: 1,
			rps: 0,
			concurrency: 1,
			signal: AbortSignal.abort(),
			adapter: {
				async apply() {
					throw new Error('admission already stopped')
				},
				async read() {
					return {
						counters: [{ counter_id: 0n, generation, value: 0n, version: 0n }],
						ledger: [],
					}
				},
			},
		})
	).rejects.toThrow('without admitting any operations')
})
