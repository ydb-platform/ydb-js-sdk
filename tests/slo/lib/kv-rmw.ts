import { identifier } from '@ydbjs/query'

import { kvTableName } from './kv.ts'

export type Increment = {
	counterId: bigint
	acknowledged: boolean
}

export type CounterRow = { counter_id: bigint; value: bigint }
export type LedgerEntry = { op_id: string; counter_id: bigint }

export function rmwTables(namespace: string | undefined) {
	let prefix = kvTableName(namespace) + '_rmw'
	return {
		counters: identifier(prefix + '_counters'),
		ledger: identifier(prefix + '_ledger'),
	}
}

class RmwIntegrityError extends Error {
	constructor(detail: string) {
		super(`KV RMW data mismatch: ${detail}`)
	}
}

export function verifyRmw(
	increments: ReadonlyMap<string, Increment>,
	counterCount: number,
	counters: CounterRow[],
	ledger: LedgerEntry[]
) {
	let expectedValues = new Map<bigint, bigint>()
	for (let id = 0; id < counterCount; id++) {
		expectedValues.set(BigInt(id), 0n)
	}

	let committedIds = new Set<string>()
	let committedWithoutAck = 0
	for (let { op_id: operationId, counter_id: counterId } of ledger) {
		let increment = increments.get(operationId)
		if (!increment || increment.counterId !== counterId || committedIds.has(operationId)) {
			throw new RmwIntegrityError(
				`Unexpected ledger entry ${operationId} for counter ${counterId}`
			)
		}

		committedIds.add(operationId)
		expectedValues.set(counterId, expectedValues.get(counterId)! + 1n)
		if (!increment.acknowledged) committedWithoutAck++
	}

	for (let { counter_id: counterId, value } of counters) {
		let expected = expectedValues.get(counterId)
		if (expected !== value) {
			throw new RmwIntegrityError(`Counter ${counterId}: expected ${expected}, got ${value}`)
		}
		expectedValues.delete(counterId)
	}
	if (expectedValues.size > 0) throw new RmwIntegrityError('Missing counters')

	for (let [operationId, increment] of increments) {
		if (increment.acknowledged && !committedIds.has(operationId)) {
			throw new RmwIntegrityError(`Missing confirmed operation ${operationId}`)
		}
	}

	return {
		acknowledged: ledger.length - committedWithoutAck,
		committedWithoutAck,
		absentFromSnapshot: increments.size - ledger.length,
	}
}
