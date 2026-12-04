import { AssertionError } from 'node:assert'
import { isDeepStrictEqual } from 'node:util'

import type { identifier, query } from '@ydbjs/query'
import { Timestamp, Uint64 } from '@ydbjs/value/primitive'

import { INTEGRITY_FAILURE } from './worker-api.ts'

export class KvDataMismatch extends AssertionError {}

export function reportKvMismatch(error: KvDataMismatch): void {
	if (process.exitCode !== INTEGRITY_FAILURE) console.error(error)
	process.exitCode = INTEGRITY_FAILURE
}

export function reportKvIncomplete(worker: string, reason: unknown): void {
	if (process.exitCode) return
	console.error('[%s] verification incomplete:', worker, reason)
	process.exitCode = 1
}

// The maximum Uint64 key is outside the random load and belongs to a single writer.
function controlRow(generation: bigint) {
	return Object.freeze({
		hash: 0n,
		id: 18446744073709551615n,
		payload_str: `slo:${generation}`,
		payload_double: 0.5,
		payload_timestamp: 1_700_000_000_000_000n,
		payload_hash: generation,
	})
}

export function kvTableName(namespace: string | undefined): string {
	if (!namespace || !/^[a-zA-Z0-9_]{1,64}$/.test(namespace))
		throw new Error('Invalid KV namespace')
	return `test_${namespace}`
}

export type ControlRow = ReturnType<typeof controlRow>
type ControlQuery = (row: ControlRow) => PromiseLike<unknown>

export function controlTable(sql: ReturnType<typeof query>, table: ReturnType<typeof identifier>) {
	let key = controlRow(0n)
	let hash = new Uint64(key.hash)
	let id = new Uint64(key.id)
	let stored = sql.fragment`SELECT MAX(payload_hash) AS generation FROM ${table} WHERE hash = ${hash} AND id = ${id}`
	return {
		generation: () =>
			sql<[{ generation: bigint | null }]>`${stored}`
				.idempotent(true)
				.isolation('onlineReadOnly'),
		write: (row: ControlRow) => {
			let generation = new Uint64(row.payload_hash)
			// A delayed write with an unknown outcome must never overwrite a newer generation.
			return sql<
				[]
			>`UPSERT INTO ${table} (hash, id, payload_str, payload_double, payload_timestamp, payload_hash)
				SELECT ${hash}, ${id}, ${row.payload_str}, ${row.payload_double},
					${new Timestamp(new Date(Number(row.payload_timestamp / 1000n)))}, ${generation}
				FROM (${stored}) AS control WHERE generation IS NULL OR generation <= ${generation}`
				.idempotent(true)
				.isolation('serializableReadWrite')
		},
		read: () =>
			sql<[ControlRow]>`SELECT hash, id, payload_str, payload_double,
			CAST(payload_timestamp AS Uint64) AS payload_timestamp, payload_hash FROM ${table}
			WHERE hash = ${hash} AND id = ${id}`
				.idempotent(true)
				.isolation('onlineReadOnly'),
	}
}

export function controlSequence() {
	let busy = false
	let generation: bigint | undefined
	let pending: ControlRow | undefined
	let verified = false

	async function reconcile(read: ControlQuery) {
		if (!pending) return
		let actual = await read(pending)
		let expected = [[Object.values(pending)]]
		pending = undefined
		if (!isDeepStrictEqual(actual, expected)) {
			throw new KvDataMismatch({
				message: 'Control row differs from the acknowledged write',
				actual,
				expected,
			})
		}
		verified = true
	}

	return {
		async check(
			storedGeneration: () => Promise<bigint>,
			write: ControlQuery,
			read: ControlQuery
		): Promise<void> {
			if (busy) return
			busy = true
			try {
				// An unanswered read must not let a later write overwrite the acknowledged generation.
				if (!pending) {
					generation ??= await storedGeneration()
					let row = controlRow(generation + 1n)
					await write(row)
					generation = row.payload_hash
					pending = row
				}
				await reconcile(read)
			} finally {
				busy = false
			}
		},
		async finish(read: ControlQuery): Promise<boolean> {
			await reconcile(read)
			return verified
		},
	}
}
