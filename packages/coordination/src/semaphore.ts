import { create } from '@bufbuild/protobuf'
import { abortable, linkSignals } from '@ydbjs/abortable'
import {
	SessionRequest_AcquireSemaphoreSchema,
	SessionRequest_CreateSemaphoreSchema,
	SessionRequest_DeleteSemaphoreSchema,
	SessionRequest_DescribeSemaphoreSchema,
	SessionRequest_ReleaseSemaphoreSchema,
	SessionRequest_UpdateSemaphoreSchema,
	type SessionResponse,
} from '@ydbjs/api/coordination'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { loggers } from '@ydbjs/debug'

import { YDBError } from '@ydbjs/error'
import * as assert from 'node:assert'

import { LeaseReleasedError, TryAcquireMissError, isTryAcquireMiss } from './errors.js'
import type { SemaphoreState, SessionTransport } from './runtime/session-transport.js'

let dbg = loggers.coordination.extend('semaphore')

let assertResultStatus = function assertResultStatus(
	status: StatusIds_StatusCode,
	issues: unknown[]
): void {
	assert.strictEqual(status, StatusIds_StatusCode.SUCCESS, new YDBError(status, issues as any[]))
}

let maxUint64 = 2n ** 64n - 1n
let emptyBytes = new Uint8Array()

// MAX_UINT64 tells the server to keep the acquire request queued indefinitely.
// A value of 0 means "return immediately if not available" (tryAcquire).
let waitIndefinitely = maxUint64

export interface CreateSemaphoreOptions {
	limit: number | bigint
	data?: Uint8Array
}

export interface DeleteSemaphoreOptions {
	force?: boolean
}

export interface AcquireSemaphoreOptions {
	count?: number | bigint
	data?: Uint8Array
	ephemeral?: boolean
	waitTimeout?: number | bigint
}

export interface DescribeSemaphoreOptions {
	owners?: boolean
	waiters?: boolean
}

export interface WatchSemaphoreOptions extends DescribeSemaphoreOptions {
	data?: boolean
}

export interface SemaphoreSessionDescription {
	data: Uint8Array
	count: bigint
	orderId: bigint
	sessionId: bigint
	timeoutMillis: bigint
}

export interface SemaphoreDescription {
	name: string
	data: Uint8Array
	count: bigint
	limit: bigint
	ephemeral: boolean
	owners?: SemaphoreSessionDescription[]
	waiters?: SemaphoreSessionDescription[]
}

export class Lease implements AsyncDisposable {
	#ac = new AbortController()
	#semaphore: Semaphore

	constructor(semaphore: Semaphore) {
		this.#semaphore = semaphore
	}

	get name(): string {
		return this.#semaphore.name
	}

	get signal(): AbortSignal {
		return this.#ac.signal
	}

	async release(signal?: AbortSignal): Promise<void> {
		if (this.#ac.signal.aborted) {
			return
		}

		signal?.throwIfAborted()
		try {
			await this.#semaphore.release(signal)
			this.#ac.abort(new LeaseReleasedError())
		} catch (error) {
			this.#ac.abort(error)
			throw error
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.release()
	}
}

export class Semaphore {
	#name: string
	#transport: SessionTransport
	#sessionSignal: AbortSignal

	constructor(name: string, transport: SessionTransport, sessionSignal: AbortSignal) {
		this.#name = name
		this.#transport = transport
		this.#sessionSignal = sessionSignal
	}

	get name(): string {
		return this.#name
	}

	/** Terminates when the session that owns this semaphore closes or expires. */
	get sessionSignal(): AbortSignal {
		return this.#sessionSignal
	}

	async create(options: CreateSemaphoreOptions, signal?: AbortSignal): Promise<void> {
		dbg.log('creating %s (limit=%s)', this.#name, options.limit)

		let response = await this.#transport.call(
			(reqId) => ({
				request: {
					case: 'createSemaphore',
					value: create(SessionRequest_CreateSemaphoreSchema, {
						reqId,
						name: this.#name,
						limit: toBigInt(options.limit),
						data: options.data ?? emptyBytes,
					}),
				},
			}),
			signal
		)

		if (response.response.case !== 'createSemaphoreResult') {
			throw new Error('Unexpected response for createSemaphore')
		}

		assertResultStatus(
			response.response.value.status as StatusIds_StatusCode,
			response.response.value.issues
		)
	}

	async update(data: Uint8Array, signal?: AbortSignal): Promise<void> {
		dbg.log('updating data on %s (%d bytes)', this.#name, data.byteLength)

		let response = await this.#transport.call(
			(reqId) => ({
				request: {
					case: 'updateSemaphore',
					value: create(SessionRequest_UpdateSemaphoreSchema, {
						reqId,
						name: this.#name,
						data,
					}),
				},
			}),
			signal
		)

		if (response.response.case !== 'updateSemaphoreResult') {
			throw new Error('Unexpected response for updateSemaphore')
		}

		assertResultStatus(
			response.response.value.status as StatusIds_StatusCode,
			response.response.value.issues
		)
	}

	async delete(options?: DeleteSemaphoreOptions, signal?: AbortSignal): Promise<void> {
		dbg.log('deleting %s%s', this.#name, options?.force ? ' (force)' : '')

		let response = await this.#transport.call(
			(reqId) => ({
				request: {
					case: 'deleteSemaphore',
					value: create(SessionRequest_DeleteSemaphoreSchema, {
						reqId,
						name: this.#name,
						force: options?.force ?? false,
					}),
				},
			}),
			signal
		)

		if (response.response.case !== 'deleteSemaphoreResult') {
			throw new Error('Unexpected response for deleteSemaphore')
		}

		assertResultStatus(
			response.response.value.status as StatusIds_StatusCode,
			response.response.value.issues
		)
		let state = this.#transport.semaphores.get(this.#name)
		if (state) {
			state.owned = false
			if (!state.pending && !state.releasing) this.#transport.semaphores.delete(this.#name)
		}
	}

	#state(): SemaphoreState {
		let state = this.#transport.semaphores.get(this.#name)
		if (!state) {
			state = { pending: 0, owned: false, cancelled: false }
			this.#transport.semaphores.set(this.#name, state)
		}
		return state
	}

	async acquire(options?: AcquireSemaphoreOptions, signal?: AbortSignal): Promise<Lease> {
		let count = toBigInt(options?.count ?? 1)
		let waitTimeout = toBigInt(options?.waitTimeout ?? waitIndefinitely)
		let data = options?.data ?? emptyBytes
		let ephemeral = options?.ephemeral ?? false

		dbg.log('waiting to acquire %s (count=%s)', this.#name, count)

		signal?.throwIfAborted()
		this.#sessionSignal.throwIfAborted()
		let state = this.#state()
		// ReleaseSemaphore targets a session and name. A retry after reconnect
		// must finish before the next acquire can take the same slot.
		while (state.releasing) {
			// oxlint-disable-next-line no-await-in-loop
			await abortable(signal, state.releasing)
			signal?.throwIfAborted()
			this.#sessionSignal.throwIfAborted()
			state = this.#state()
		}

		let awaitingResult = false
		state.pending++
		try {
			let { response } = await this.#transport.call(
				(reqId) => {
					let value = create(SessionRequest_AcquireSemaphoreSchema, {
						reqId,
						name: this.#name,
						timeoutMillis: waitTimeout,
						count,
						data,
						ephemeral,
					})
					awaitingResult = true
					return { request: { case: 'acquireSemaphore', value } }
				},
				signal,
				() => {
					// Queueing proves the session no longer owns the semaphore, even
					// if it was force-deleted and recreated by another session.
					state.owned = false
				}
			)
			awaitingResult = false
			this.#sessionSignal.throwIfAborted()
			if (response.case !== 'acquireSemaphoreResult') {
				throw new Error('Unexpected response for acquireSemaphore')
			}
			assertResultStatus(response.value.status as StatusIds_StatusCode, response.value.issues)
			if (!response.value.acquired) throw new TryAcquireMissError()

			state.owned = true
			dbg.log('acquired %s', this.#name)
			return new Lease(this)
		} finally {
			if (awaitingResult && signal?.aborted) state.cancelled = true
			state.pending--
			// Concurrent acquires can update an existing lease or supersede a waiter.
			// Releasing while another claim is live would revoke it as well.
			if (!state.pending && !state.owned && !state.releasing) {
				if (state.cancelled && !this.#transport.signal.aborted) {
					void this.release().catch(() => {
						if (!this.#transport.signal.aborted)
							dbg.log('semaphore cancellation failed')
					})
				} else {
					this.#transport.semaphores.delete(this.#name)
				}
			}
		}
	}

	async release(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted()
		this.#sessionSignal.throwIfAborted()
		let state = this.#state()
		// Once started, release belongs to the session. A caller can stop
		// waiting without letting a later acquisition overtake it.
		state.releasing ??= this.#release(state)
		return abortable(signal, state.releasing)
	}

	async #release(state: SemaphoreState): Promise<void> {
		try {
			dbg.log('releasing %s', this.#name)

			let response = await this.#transport.call((reqId) => ({
				request: {
					case: 'releaseSemaphore',
					value: create(SessionRequest_ReleaseSemaphoreSchema, {
						reqId,
						name: this.#name,
					}),
				},
			}))

			if (response.response.case !== 'releaseSemaphoreResult') {
				throw new Error('Unexpected response for releaseSemaphore')
			}

			assertResultStatus(
				response.response.value.status as StatusIds_StatusCode,
				response.response.value.issues
			)
			state.owned = false
			state.cancelled = false
		} finally {
			delete state.releasing
			if (!state.pending && !state.owned) this.#transport.semaphores.delete(this.#name)
		}
	}

	async tryAcquire(
		options?: AcquireSemaphoreOptions,
		signal?: AbortSignal
	): Promise<Lease | null> {
		dbg.log('trying to acquire %s without waiting (count=%s)', this.#name, options?.count ?? 1)

		try {
			return await this.acquire({ ...options, waitTimeout: 0n }, signal)
		} catch (error) {
			if (isTryAcquireMiss(error)) {
				dbg.log('%s is already held, skipping', this.#name)
				return null
			}

			throw error
		}
	}

	async describe(
		options?: DescribeSemaphoreOptions,
		signal?: AbortSignal
	): Promise<SemaphoreDescription> {
		let response = await this.#transport.call(
			(reqId) => ({
				request: {
					case: 'describeSemaphore',
					value: create(SessionRequest_DescribeSemaphoreSchema, {
						reqId,
						name: this.#name,
						includeOwners: options?.owners ?? false,
						includeWaiters: options?.waiters ?? false,
						watchData: false,
						watchOwners: false,
					}),
				},
			}),
			signal
		)

		if (response.response.case !== 'describeSemaphoreResult') {
			throw new Error('Unexpected response for describeSemaphore')
		}

		assertResultStatus(
			response.response.value.status as StatusIds_StatusCode,
			response.response.value.issues
		)

		let raw = response.response.value.semaphoreDescription
		if (!raw) {
			throw new Error('Missing semaphore description in response')
		}

		return mapDescription(raw)
	}

	async *watch(
		options?: WatchSemaphoreOptions,
		signal?: AbortSignal
	): AsyncIterable<SemaphoreDescription> {
		using combined = linkSignals(this.#sessionSignal, signal)
		combined.signal.throwIfAborted()
		using subscription = this.#transport.watch(this.#name)

		let describeAndWatch = async (): Promise<SemaphoreDescription> => {
			let watchReqId!: bigint

			let response = await this.#transport.call((reqId) => {
				watchReqId = reqId
				return {
					request: {
						case: 'describeSemaphore',
						value: create(SessionRequest_DescribeSemaphoreSchema, {
							reqId,
							name: this.#name,
							includeOwners: options?.owners ?? false,
							includeWaiters: options?.waiters ?? false,
							watchData: options?.data ?? false,
							watchOwners: options?.owners ?? false,
						}),
					},
				}
			}, combined.signal)

			if (response.response.case !== 'describeSemaphoreResult') {
				throw new Error('Unexpected response for describeSemaphore (watch)')
			}

			assertResultStatus(
				response.response.value.status as StatusIds_StatusCode,
				response.response.value.issues
			)

			let raw = response.response.value.semaphoreDescription
			if (!raw) {
				throw new Error('Missing semaphore description in watch result')
			}

			if (response.response.value.watchAdded) {
				subscription.updateReqId(watchReqId)
			}

			return mapDescription(raw)
		}

		let description = await describeAndWatch()
		combined.signal.throwIfAborted()
		yield description

		// oxlint-disable-next-line no-await-in-loop
		while (!(await subscription.queue.take(combined.signal)).done) {
			combined.signal.throwIfAborted()
			// Re-arm the one-shot watch before delivering each update.
			// oxlint-disable-next-line no-await-in-loop
			description = await abortable(combined.signal, describeAndWatch())
			combined.signal.throwIfAborted()
			yield description
		}
	}
}

let toBigInt = function toBigInt(value: number | bigint): bigint {
	if (typeof value === 'bigint') {
		return value
	}

	if (value === Infinity) {
		return maxUint64
	}

	return BigInt(value)
}

type RawDescription = NonNullable<
	Extract<
		SessionResponse['response'],
		{ case: 'describeSemaphoreResult' }
	>['value']['semaphoreDescription']
>

let mapDescription = function mapDescription(raw: RawDescription): SemaphoreDescription {
	return {
		name: raw.name,
		data: raw.data,
		count: raw.count,
		limit: raw.limit,
		ephemeral: raw.ephemeral,
		owners: raw.owners.map((item) => ({
			data: item.data,
			count: item.count,
			orderId: item.orderId,
			sessionId: item.sessionId,
			timeoutMillis: item.timeoutMillis,
		})),
		waiters: raw.waiters.map((item) => ({
			data: item.data,
			count: item.count,
			orderId: item.orderId,
			sessionId: item.sessionId,
			timeoutMillis: item.timeoutMillis,
		})),
	}
}
