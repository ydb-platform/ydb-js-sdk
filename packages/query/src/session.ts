import { tracingChannel } from 'node:diagnostics_channel'

import { linkSignals } from '@ydbjs/abortable'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { QueryServiceDefinition, type SessionState } from '@ydbjs/api/query'
import { type Driver, type DriverIdentity, kReportNodeShutdown } from '@ydbjs/core'
import { loggers } from '@ydbjs/debug'
import { YDBError } from '@ydbjs/error'

/**
 * Why the SDK stopped using a session. Carried on
 * `tracing:ydb:query.session.delete` and `ydb:query.session.closed`.
 *
 *   - 'pool_close'    — pool is tearing down; we tell the server.
 *   - 'attach_failed' — initial AttachStream rejected; session never lived.
 *   - 'stream_closed' — attach stream ended without a shutdown hint.
 *   - 'session_shutdown' — the server is draining this session.
 *   - 'node_shutdown' — the server is draining its node.
 *   - 'stream_error' — attach stream errored mid-flight.
 *   - 'invalidated' — an interrupted query left the session unsafe to reuse.
 *
 * No `user_close` — users do not manage sessions. No `evicted` /
 * `release_dead` — those were pool-side observations of stream death, the
 * underlying `stream_*` reason now propagates through.
 */
export type SessionCloseReason =
	| 'pool_close'
	| 'attach_failed'
	| 'stream_closed'
	| 'session_shutdown'
	| 'node_shutdown'
	| 'stream_error'
	| 'invalidated'

type SessionDeleteCtx = {
	driver: DriverIdentity
	sessionId: string
	nodeId: bigint
	reason: SessionCloseReason
	/** ms */
	uptime: number
}

export let sessionDeleteCh = tracingChannel<SessionDeleteCtx, SessionDeleteCtx>(
	'tracing:ydb:query.session.delete'
)

let dbg = loggers.query.extend('session')

export class SessionAbortedError extends Error {
	readonly sessionId: string
	readonly reason: SessionCloseReason

	constructor(sessionId: string, reason: SessionCloseReason) {
		super(`session ${sessionId} aborted: ${reason}`)
		this.name = 'SessionAbortedError'
		this.sessionId = sessionId
		this.reason = reason
	}
}

/**
 * Thrown when an RPC is started against a session that already has an in-flight
 * RPC. YDB processes RPCs on a session sequentially, so concurrent statements
 * on the same session would otherwise block on a server-side lock.
 */
export class SessionBusyError extends Error {
	readonly sessionId: string

	constructor(sessionId: string) {
		super(
			`session ${sessionId} is already executing another RPC. ` +
				`YDB sessions are single-threaded; await the previous statement before starting a new one.`
		)
		this.name = 'SessionBusyError'
		this.sessionId = sessionId
	}
}

type Lease<T> = Disposable & {
	readonly session: T
	readonly signal: AbortSignal
}

abstract class SessionLock {
	readonly id: string
	onUnavailable: ((error: SessionAbortedError) => void) | undefined
	#lease: AbortController | undefined
	#claim: Disposable | undefined
	#closeError: SessionAbortedError | undefined

	protected constructor(id: string) {
		this.id = id
	}

	get alive(): boolean {
		return !this.#closeError
	}

	assertUsable(): void {
		if (this.#closeError) throw this.#closeError
	}

	lease(release: () => void): Lease<this> {
		this.assertUsable()
		if (this.#lease) throw new Error(`Session ${this.id} is already leased.`)
		let owner = new AbortController()
		this.#lease = owner
		return {
			session: this,
			signal: owner.signal,
			[Symbol.dispose]: () => {
				if (this.#lease !== owner) return
				this.#lease = undefined
				release()
			},
		}
	}

	// One lease can execute several statements, but only one at a time.
	claim(): Disposable {
		this.assertUsable()
		if (this.#claim) throw new SessionBusyError(this.id)
		let claim = {
			[Symbol.dispose]: () => {
				if (this.#claim === claim) this.#claim = undefined
			},
		}
		this.#claim = claim
		return claim
	}

	protected markUnavailable(reason: SessionCloseReason): void {
		if (this.#closeError) return
		this.#closeError = new SessionAbortedError(this.id, reason)
		this.onUnavailable?.(this.#closeError)
	}

	protected abort(reason: SessionCloseReason): void {
		this.markUnavailable(reason)
		this.#lease?.abort(this.#closeError)
	}
}

export class Session extends SessionLock {
	readonly nodeId: bigint
	readonly createdAt: number = Date.now()
	lastUsedAt: number = Date.now()

	#driver: Driver
	#encodedId: Uint8Array | undefined
	#attach = new AbortController()
	#closing = false
	#deleting = new AbortController()
	#closed: Promise<void> | undefined

	private constructor(driver: Driver, id: string, nodeId: bigint) {
		super(id)
		this.#driver = driver
		this.nodeId = nodeId
	}

	get encodedId(): Uint8Array {
		this.#encodedId ??= QueryServiceDefinition.executeQuery.requestSerialize({
			sessionId: this.id,
		})

		return this.#encodedId
	}

	/**
	 * Create a session on the server and bind an attachSession stream to it.
	 * On attach failure, DeleteSession is fired and forgotten — the caller
	 * doesn't pay latency for cleanup, and if the RPC fails the server-side
	 * TTL reaps the session anyway.
	 */
	static async open(
		driver: Driver,
		signal?: AbortSignal,
		cleanupSignal?: AbortSignal
	): Promise<Session> {
		let bootstrap = driver.createClient(QueryServiceDefinition)
		let resp = await bootstrap.createSession({}, signal ? { signal } : {})
		if (resp.status !== StatusIds_StatusCode.SUCCESS) {
			throw new YDBError(resp.status, resp.issues)
		}

		let session = new Session(driver, resp.sessionId, resp.nodeId)
		try {
			await session.#bindAttach(signal)
			return session
		} catch (err) {
			dbg.log('attach failed for %s, firing DeleteSession in background', session.id)
			session.#attach.abort() // defensive: ensure stream is torn down
			if (!cleanupSignal?.aborted) {
				void session.#deleteOnServer('attach_failed', cleanupSignal)
			}
			throw err
		}
	}

	async #bindAttach(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted()

		// Forward external cancellation into our attach controller so the
		// gRPC stream is torn down as soon as the caller aborts. `detach`
		// is only set when we actually subscribed, so we can't accidentally
		// remove a listener that was never added.
		let detach: (() => void) | undefined
		if (signal) {
			let handler = () => this.#attach.abort(signal.reason)
			signal.addEventListener('abort', handler, { once: true })
			detach = () => signal.removeEventListener('abort', handler)
		}

		try {
			let client = this.#driver.createClient(QueryServiceDefinition, this.nodeId)
			let stream = client.attachSession(
				{ sessionId: this.id },
				{ signal: this.#attach.signal }
			)
			let iterator = stream[Symbol.asyncIterator]()

			let first = await iterator.next()
			if (first.done) {
				throw new YDBError(StatusIds_StatusCode.BAD_SESSION, [])
			}
			if (first.value.status !== StatusIds_StatusCode.SUCCESS) {
				throw new YDBError(first.value.status, first.value.issues)
			}

			dbg.log('attached session %s on node %d', this.id, this.nodeId)
			this.#runMonitor(stream).catch(() => {})
		} finally {
			detach?.()
		}
	}

	/**
	 * Drives the attach stream until it closes or errors. `for await` on
	 * break/throw auto-calls the iterator's `return()`, which cancels the
	 * underlying gRPC call — no dangling stream.
	 */
	async #runMonitor(stream: AsyncIterable<SessionState>): Promise<void> {
		let reason: SessionCloseReason = 'stream_closed'
		try {
			for await (let msg of stream) {
				if (msg.status !== StatusIds_StatusCode.SUCCESS) {
					reason = 'stream_error'
					break
				}
				let hint = msg.sessionHint.case
				if (hint !== 'nodeShutdown' && hint !== 'sessionShutdown') continue
				if (hint === 'nodeShutdown') this.#driver[kReportNodeShutdown]?.(this.nodeId)
				// ydbd ends AttachSession before the outstanding RPC has its result.
				this.markUnavailable(hint === 'nodeShutdown' ? 'node_shutdown' : 'session_shutdown')
			}
		} catch {
			reason = 'stream_error'
		} finally {
			if (this.alive) this.#markBroken(reason)
		}
	}

	#markBroken(reason: SessionCloseReason): void {
		this.abort(reason)
		this.#attach.abort()
		dbg.log('session %s marked broken (%s)', this.id, reason)
	}

	async #deleteOnServer(reason: SessionCloseReason, signal?: AbortSignal): Promise<void> {
		using linked = linkSignals(signal, this.#deleting.signal)
		let ctx: SessionDeleteCtx = {
			driver: this.#driver.identity,
			sessionId: this.id,
			nodeId: this.nodeId,
			reason,
			uptime: Date.now() - this.createdAt,
		}
		await sessionDeleteCh
			.tracePromise(async () => {
				linked.signal.throwIfAborted()
				let client = this.#driver.createClient(QueryServiceDefinition, this.nodeId)
				await client.deleteSession({ sessionId: this.id }, { signal: linked.signal })
			}, ctx)
			.catch((err) => {
				dbg.log('deleteSession for %s failed: %O', this.id, err)
			})
	}

	close(reason: SessionCloseReason): Promise<void> {
		if (this.#closed) return this.#closed
		if (this.#closing) return Promise.resolve()
		this.#closing = true
		let alive = this.alive
		this.#markBroken(reason)
		this.#closed = alive ? this.#deleteOnServer(reason) : Promise.resolve()
		return this.#closed
	}

	destroy(reason: SessionCloseReason): void {
		this.#closing = true
		this.#deleting.abort()
		this.#markBroken(reason)
	}

	invalidate(): void {
		this.destroy('invalidated')
	}
}
