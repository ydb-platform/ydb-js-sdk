import { tracingChannel } from 'node:diagnostics_channel'
import { AsyncLocalStorage } from 'node:async_hooks'

import { create } from '@bufbuild/protobuf'
import { abortable, linkSignals } from '@ydbjs/abortable'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import {
	ExecMode,
	type ExecuteQueryResponsePart,
	QueryServiceDefinition,
	StatsMode,
	Syntax,
	type TransactionControl,
	TransactionControlSchema,
	TransactionSettingsSchema,
} from '@ydbjs/api/query'
import type { Column } from '@ydbjs/api/value'
import type { Driver, DriverIdentity } from '@ydbjs/core'
import { CommitError, YDBError } from '@ydbjs/error'
import { TransactionCompletionError } from './transaction-completion.js'
import { type Metadata, createObjectRow, decodeCell, encodedQueryService } from './wire.js'
import {
	type RetryConfig,
	type RetryContext,
	defaultRetryConfig,
	isRetryableError,
	retry,
} from '@ydbjs/retry'

import { type QueryParameters, encodeParameters } from './parameters.js'
import { cancellationError } from './cancellation.js'
import { AttemptScope } from './ctx.js'

import { type Session, SessionAbortedError } from './session.js'
import {
	SessionPool,
	SessionPoolClosedError,
	type SessionPoolOptions,
	sessionAcquireCh,
} from './session-pool.js'
import { type QueryPart, QueryStream, type QuerySummary } from './stream.js'
import { type QueryResult, type ResultTypes, collect } from './result.js'
import { VirtualTimestamp } from './virtual-timestamp.js'

export { type QueryStream, type QueryPart, type QuerySummary } from './stream.js'
export type { QueryResult, ResultSet, ResultTypes } from './result.js'

export type { QueryParameters } from './parameters.js'

let transactionModes = [
	'serializableReadWrite',
	'strictSerializableReadWrite',
	'snapshotReadOnly',
	'snapshotReadWrite',
] as const
let statementModes = [...transactionModes, 'implicit', 'onlineReadOnly', 'staleReadOnly'] as const
export type Isolation = (typeof statementModes)[number]

export interface OperationOptions {
	signal?: AbortSignal | undefined
	timeout?: number | undefined
	idempotent?: boolean | undefined
	retry?: Pick<RetryConfig, 'budget' | 'strategy'> | undefined
	onRetry?: ((context: RetryContext) => void) | undefined
}

export interface StatementOptions extends Pick<OperationOptions, 'signal' | 'timeout'> {
	syntax?: Exclude<Syntax, Syntax.UNSPECIFIED> | undefined
	isolation?: Isolation | undefined
	allowInconsistentReads?: boolean | undefined
	statsMode?: StatsMode | undefined
	poolId?: string | undefined
	rowMode?: 'object' | 'array' | undefined
	raw?: boolean | undefined
	/** Target wire size of a result part; a single large row can exceed it. */
	responsePartLimitBytes?: number | undefined
	onMetadata?: ((metadata: Metadata) => void) | undefined
}

type TransactionIsolation = (typeof transactionModes)[number]

export interface TransactionOptions extends OperationOptions {
	isolation?: TransactionIsolation | undefined
}

// An async override of QueryClient.retryTransaction returns a plain Promise.
type RetryTransactionPromise<T> = Promise<T> & {
	commitTimestamp?(): VirtualTimestamp | undefined
}

export interface TransactionPromise<T> extends Promise<T> {
	/** The server's commit position, if reported for a confirmed write. */
	commitTimestamp(): VirtualTimestamp | undefined
}

type TransactionSummary = Pick<QuerySummary, 'commitTimestamp'>

export function transactionPromise<T>(
	run: (summary: TransactionSummary) => Promise<T>
): TransactionPromise<T> {
	let summary: TransactionSummary = {}
	return Object.assign(run(summary), { commitTimestamp: () => summary.commitTimestamp })
}

export interface QueryClientOptions {
	poolOptions?: SessionPoolOptions | undefined
}

export type TransactionStatementOptions = Omit<
	StatementOptions,
	'isolation' | 'allowInconsistentReads'
>

/** Each attempt binds values supplied by its callback. Keep inputs that must survive replay under the caller's control. */
export interface QueryExecutor {
	readonly signal: AbortSignal
	readonly sessionId: string
	readonly nodeId: bigint
	execute<T extends ResultTypes = ResultTypes>(
		text: string,
		parameters?: QueryParameters,
		options?: StatementOptions
	): Promise<QueryResult<T>>
	stream<Row = Record<string, unknown>>(
		text: string,
		parameters?: QueryParameters,
		options?: StatementOptions
	): QueryStream<Row>
}

export interface Transaction extends QueryExecutor {
	readonly transactionId: string
	/** The mode selected for BeginTransaction, including the default. */
	readonly isolation: TransactionIsolation
	/** Available in onClose if the server confirmed a write in this attempt. */
	readonly commitTimestamp?: VirtualTimestamp | undefined
	execute<T extends ResultTypes = ResultTypes>(
		text: string,
		parameters?: QueryParameters,
		options?: TransactionStatementOptions
	): Promise<QueryResult<T>>
	stream<Row = Record<string, unknown>>(
		text: string,
		parameters?: QueryParameters,
		options?: TransactionStatementOptions
	): QueryStream<Row>
	/** Runs before the commit RPC; used by transactional Topic producers and consumers. */
	beforeCommit(fn: (signal?: AbortSignal) => void | Promise<void>): void
	/** @deprecated Use beforeCommit. This hook runs before the commit RPC. */
	onCommit(fn: (signal?: AbortSignal) => void | Promise<void>): void
	onRollback(fn: (error: unknown, signal?: AbortSignal) => void | Promise<void>): void
	/** False means commit was not confirmed, including an unknown outcome. */
	onClose(fn: (committed: boolean, signal?: AbortSignal) => void | Promise<void>): void
}

type ExecuteContext = {
	driver: DriverIdentity
	text: string
	sessionId: string
	nodeId: bigint
	idempotent: boolean
	isolation: string
}
type TxContext = { driver: DriverIdentity; sessionId: string; nodeId: bigint; txId: string }
let executeCh = tracingChannel<ExecuteContext>('tracing:ydb:query.execute')
let beginCh = tracingChannel<{
	driver: DriverIdentity
	sessionId: string
	nodeId: bigint
	isolation: string
}>('tracing:ydb:query.begin')
let commitCh = tracingChannel<TxContext>('tracing:ydb:query.commit')
let rollbackCh = tracingChannel<TxContext>('tracing:ydb:query.rollback')
let transactionCh = tracingChannel<{
	driver: DriverIdentity
	isolation: string
	idempotent: boolean
}>('tracing:ydb:query.transaction')

class StreamClosedError extends Error {
	constructor(cause: unknown) {
		super('Query stream was closed before completion.', { cause })
	}
}

export class MetadataObserverError extends Error {
	commitTimestamp?: VirtualTimestamp

	constructor(cause: unknown) {
		super('Query metadata observer failed.', { cause })
	}
}

type PreparedQuery = {
	text: string
	bytes: Uint8Array
	options: StatementOptions
}

let executorAttempts = new WeakMap<QueryExecutor, Attempt>()

let executeMethod = QueryServiceDefinition.executeQuery

/** @internal Encode one statement before it can wait for a session or enter a retry. */
export function prepareQuery(
	text: string,
	parameters: QueryParameters,
	options: StatementOptions = {},
	transactionId = ''
): PreparedQuery {
	validateOperation(options)

	if (typeof text !== 'string') {
		throw new TypeError('Query text must be a string.')
	}

	let encoded = encodeParameters(parameters)

	if (
		options.rowMode !== undefined &&
		options.rowMode !== 'object' &&
		options.rowMode !== 'array'
	) {
		throw new TypeError('rowMode must be object or array.')
	}

	if (options.isolation !== undefined && !statementModes.includes(options.isolation)) {
		throw new TypeError('Unsupported query isolation.')
	}

	if (
		options.syntax !== undefined &&
		options.syntax !== Syntax.YQL_V1 &&
		options.syntax !== Syntax.PG
	) {
		throw new TypeError('Unsupported query syntax.')
	}

	if (
		options.responsePartLimitBytes !== undefined &&
		(!Number.isSafeInteger(options.responsePartLimitBytes) ||
			options.responsePartLimitBytes < 0 ||
			options.responsePartLimitBytes > 32 * 1024 * 1024)
	) {
		throw new RangeError('responsePartLimitBytes must be an integer between 0 and 33554432.')
	}

	let txControl: TransactionControl | undefined

	if (transactionId) {
		txControl = create(TransactionControlSchema, {
			txSelector: { case: 'txId', value: transactionId },
		})
	} else if (options.isolation && options.isolation !== 'implicit') {
		let settings = create(TransactionSettingsSchema, {
			txMode:
				options.isolation === 'onlineReadOnly'
					? {
							case: options.isolation,
							value: {
								allowInconsistentReads: options.allowInconsistentReads ?? false,
							},
						}
					: { case: options.isolation, value: {} },
		})

		txControl = create(TransactionControlSchema, {
			commitTx: true,
			txSelector: { case: 'beginTx', value: settings },
		})
	}

	let bytes = executeMethod.requestSerialize({
		query: {
			case: 'queryContent',
			value: { syntax: options.syntax ?? Syntax.YQL_V1, text },
		},
		parameters: encoded,
		execMode: ExecMode.EXECUTE,
		statsMode: options.statsMode ?? StatsMode.UNSPECIFIED,
		poolId: options.poolId ?? '',
		responsePartLimitBytes: BigInt(options.responsePartLimitBytes ?? 1024 * 1024),
		...(txControl ? { txControl } : {}),
	})

	return { text, bytes, options: { ...options } }
}

/** @internal Only SDK-owned retry callbacks may reuse an already encoded statement. */
export function executePrepared<T extends ResultTypes = ResultTypes>(
	executor: QueryExecutor,
	prepared: PreparedQuery
): Promise<QueryResult<T>> {
	let attempt = executorAttempts.get(executor)

	if (!attempt) {
		throw new TypeError('An encoded query requires a QueryClient attempt.')
	}

	attempt.check()

	return collect<T>(attempt.open<T[number]>(prepared))
}

function validateOperation(options: OperationOptions): void {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Operation options must be an object.')
	}
	if (options.signal?.aborted) throw cancellationError(options.signal.reason)
	if (options.idempotent !== undefined && typeof options.idempotent !== 'boolean')
		throw new TypeError('idempotent must be a boolean.')
	if (options.onRetry !== undefined && typeof options.onRetry !== 'function')
		throw new TypeError('onRetry must be a callback.')
	if (
		options.retry !== undefined &&
		(options.retry === null ||
			typeof options.retry !== 'object' ||
			Array.isArray(options.retry))
	)
		throw new TypeError('retry must be an object with a budget or strategy.')
	let budget = options.retry?.budget
	if (budget !== undefined && typeof budget !== 'number' && typeof budget !== 'function')
		throw new TypeError('Retry budget must be a number or callback.')
	if (
		typeof budget === 'number' &&
		budget !== Infinity &&
		(!Number.isSafeInteger(budget) || budget <= 0)
	)
		throw new RangeError('Retry budget must be a positive integer or Infinity.')
	let strategy = options.retry?.strategy
	if (strategy !== undefined && typeof strategy !== 'number' && typeof strategy !== 'function')
		throw new TypeError('Retry strategy must be a delay or callback.')
	if (typeof strategy === 'number' && (!Number.isFinite(strategy) || strategy < 0))
		throw new RangeError('Retry delay must be a non-negative finite number.')
}

function validateStatement(options: StatementOptions): void {
	for (let name of ['idempotent', 'retry', 'onRetry']) {
		if (name in options)
			throw new TypeError(
				`${name} belongs to retrySession() or retryTransaction(), not a statement.`
			)
	}
}

function timeoutSignal(options: OperationOptions): AbortSignal | undefined {
	return options.timeout === undefined ? undefined : AbortSignal.timeout(options.timeout)
}

/** Owns one session lease and all query streams started within one callback attempt. */
class Attempt implements QueryExecutor {
	readonly signal: AbortSignal
	readonly cancellationSignal: AbortSignal
	readonly sessionId: string
	readonly nodeId: bigint
	readonly idempotent: boolean
	transactionId = ''
	committed = false
	#driver: Driver
	#session: Session
	#streams = new Set<QueryStream<unknown>>()
	#active = true
	#sealed = false
	#failure: unknown
	#failed = false
	#commitHooks: Array<(signal?: AbortSignal) => void | Promise<void>> | undefined = []
	rollbackHooks: Array<(error: unknown, signal?: AbortSignal) => void | Promise<void>> = []
	closeHooks: Array<(committed: boolean, signal?: AbortSignal) => void | Promise<void>> = []

	constructor(
		driver: Driver,
		session: Session,
		signal: AbortSignal,
		cancellationSignal: AbortSignal,
		idempotent: boolean
	) {
		this.#driver = driver
		this.#session = session
		this.signal = signal
		this.cancellationSignal = cancellationSignal
		this.idempotent = idempotent
		this.sessionId = session.id
		this.nodeId = session.nodeId
	}

	check(): void {
		if (!this.#active)
			throw new Error(
				'Query attempt has ended; execution is aborted and its executor cannot be reused.'
			)
		if (this.#sealed) throw new Error('Transaction has ended; its executor is closed.')
		if (this.#failed) throw this.#failure
		this.signal.throwIfAborted()
		this.#session.assertUsable()
	}

	beforeCommit(fn: (signal?: AbortSignal) => void | Promise<void>): void {
		this.check()
		if (typeof fn !== 'function') throw new TypeError('beforeCommit() requires a callback.')
		if (!this.#commitHooks) throw new Error('Commit hooks have already started.')
		this.#commitHooks.push(fn)
	}

	takeCommitHooks(): Array<(signal?: AbortSignal) => void | Promise<void>> {
		if (!this.#commitHooks) throw new Error('Commit hooks have already started.')
		let hooks = this.#commitHooks
		this.#commitHooks = undefined
		return hooks
	}

	onRollback(fn: (error: unknown, signal?: AbortSignal) => void | Promise<void>): void {
		this.check()
		if (typeof fn !== 'function') throw new TypeError('onRollback() requires a callback.')
		this.rollbackHooks.push(fn)
	}
	onClose(fn: (committed: boolean, signal?: AbortSignal) => void | Promise<void>): void {
		this.check()
		if (typeof fn !== 'function') throw new TypeError('onClose() requires a callback.')
		this.closeHooks.push(fn)
	}

	async execute<T extends ResultTypes = ResultTypes>(
		text: string,
		parameters: QueryParameters = {},
		options: StatementOptions = {}
	): Promise<QueryResult<T>> {
		return collect<T>(this.stream<T[number]>(text, parameters, options))
	}

	stream<Row = Record<string, unknown>>(
		text: string,
		parameters: QueryParameters = {},
		options: StatementOptions = {}
	): QueryStream<Row> {
		this.check()
		validateStatement(options)

		if (
			this.transactionId &&
			(options.isolation !== undefined || options.allowInconsistentReads !== undefined)
		) {
			throw new TypeError(
				'Transaction isolation belongs to retryTransaction(), not a statement.'
			)
		}

		// Serialization owns the bytes before asynchronous work. A new callback attempt encodes anew.
		return this.open<Row>(prepareQuery(text, parameters, options, this.transactionId))
	}

	open<Row>(prepared: PreparedQuery): QueryStream<Row> {
		let timeout = timeoutSignal(prepared.options)
		let stream: QueryStream<Row> = new QueryStream<Row>(
			(signal) => this.#read<Row>(prepared, signal),
			[
				this.signal,
				...(prepared.options.signal ? [prepared.options.signal] : []),
				...(timeout ? [timeout] : []),
			],
			(cancelled) => {
				this.#streams.delete(stream as QueryStream<unknown>)
				if (!this.#failed && cancelled && cancelled.reason !== this.signal.reason) {
					this.#failed = true
					this.#failure = new StreamClosedError(cancelled.reason)
				}
			}
		)
		this.#streams.add(stream as QueryStream<unknown>)
		return stream
	}

	async *#read<Row>(
		prepared: PreparedQuery,
		signal: AbortSignal
	): AsyncGenerator<QueryPart<Row>, QuerySummary> {
		this.check()
		let finished = false
		try {
			let summary = yield* readQuery<Row>(
				this.#driver,
				this.#session,
				prepared,
				signal,
				this.idempotent
			)
			finished = true
			return summary
		} catch (error) {
			this.#failed = true
			this.#failure =
				signal.aborted && error === signal.reason && error !== this.signal.reason
					? new StreamClosedError(error)
					: error
			throw error
		} finally {
			if (!finished && !this.#failed) {
				this.#failed = true
				this.#failure =
					signal.aborted && signal.reason === this.signal.reason
						? signal.reason
						: new StreamClosedError(signal.reason)
			}
		}
	}

	failure(error: unknown): unknown {
		if (error instanceof TransactionCompletionError) return error
		if (this.cancellationSignal.aborted) return this.cancellationSignal.reason
		if (this.#failure instanceof StreamClosedError && error === this.#failure.cause)
			return this.#failure
		return this.#failed && this.signal.aborted && error === this.signal.reason
			? this.#failure
			: error
	}

	assertConsumed(): void {
		if (!this.#active) throw new Error('Query attempt has ended.')
		if (this.#failed) throw this.#failure
		if (this.#streams.size)
			throw new Error('Consume query streams inside the callback before it returns.')
	}

	async finish(): Promise<void> {
		this.#active = false
		await Promise.allSettled(
			[...this.#streams].map((stream) =>
				stream.throw(
					new Error('Query attempt has ended; its streams cannot escape the callback.')
				)
			)
		)
		this.#streams.clear()
		this.#commitHooks = undefined
		this.rollbackHooks.length = 0
		this.closeHooks.length = 0
	}

	invalidate(): void {
		this.#session.invalidate()
	}
	seal(): void {
		this.#sealed = true
	}
}

function executorScope(attempt: Attempt): QueryExecutor {
	let executor = Object.freeze({
		signal: attempt.signal,
		sessionId: attempt.sessionId,
		nodeId: attempt.nodeId,
		execute: attempt.execute.bind(attempt),
		stream: attempt.stream.bind(attempt),
	})

	executorAttempts.set(executor, attempt)

	return executor
}

function transactionScope(
	attempt: Attempt,
	summary: TransactionSummary,
	isolation: TransactionIsolation
): Transaction {
	let beforeCommit = attempt.beforeCommit.bind(attempt)
	return Object.freeze({
		...executorScope(attempt),
		transactionId: attempt.transactionId,
		isolation,
		get commitTimestamp() {
			return attempt.committed ? summary.commitTimestamp : undefined
		},
		beforeCommit,
		onCommit: beforeCommit,
		onRollback: attempt.onRollback.bind(attempt),
		onClose: attempt.onClose.bind(attempt),
	})
}

export class QueryClient implements AsyncDisposable, Disposable {
	#driver: Driver
	#pool: SessionPool
	#destroyed = new AbortController()
	#transactions = new WeakSet<Transaction>()

	constructor(driver: Driver, options: QueryClientOptions = {}) {
		if (options === null || typeof options !== 'object' || Array.isArray(options))
			throw new TypeError('QueryClient options must be an object')
		this.#driver = driver
		this.#pool = new SessionPool(driver, options.poolOptions)
	}

	get signal(): AbortSignal {
		return this.#destroyed.signal
	}

	/** Underlying transport, owned by the caller. */
	get driver(): Driver {
		return this.#driver
	}

	get closed(): boolean {
		return this.#pool.closed
	}
	close(): Promise<void> {
		return this.#pool.close()
	}
	destroy(): void {
		this.#destroyed.abort(new SessionPoolClosedError())
		this.#pool.destroy()
	}
	[Symbol.dispose](): void {
		this.destroy()
	}
	async [Symbol.asyncDispose](): Promise<void> {
		await this.close()
	}

	retrySession<T>(
		callback: (executor: QueryExecutor, signal: AbortSignal) => Promise<T>
	): Promise<T>
	retrySession<T>(
		options: OperationOptions,
		callback: (executor: QueryExecutor, signal: AbortSignal) => Promise<T>
	): Promise<T>
	async retrySession<T>(
		optionsOrCallback:
			| OperationOptions
			| ((executor: QueryExecutor, signal: AbortSignal) => Promise<T>),
		callback?: (executor: QueryExecutor, signal: AbortSignal) => Promise<T>
	): Promise<T> {
		if (typeof optionsOrCallback === 'function' && callback !== undefined)
			throw new TypeError('Use retrySession(options, callback).')
		let options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
		let caller = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
		if (typeof caller !== 'function')
			throw new TypeError('retrySession() requires an async callback.')
		return this.#run(options, (attempt) =>
			abortable(
				attempt.cancellationSignal,
				Promise.resolve(caller(executorScope(attempt), attempt.signal))
			)
		)
	}

	/** Checks which client issued the transaction, even after its attempt ends. */
	ownsTransaction(transaction: Transaction): boolean {
		return this.#transactions.has(transaction)
	}

	retryTransaction<T>(
		callback: (transaction: Transaction, signal: AbortSignal) => Promise<T>
	): RetryTransactionPromise<T>
	retryTransaction<T>(
		options: TransactionOptions,
		callback: (transaction: Transaction, signal: AbortSignal) => Promise<T>
	): RetryTransactionPromise<T>
	retryTransaction<T>(
		optionsOrCallback:
			| TransactionOptions
			| ((transaction: Transaction, signal: AbortSignal) => Promise<T>),
		callback?: (transaction: Transaction, signal: AbortSignal) => Promise<T>
	): TransactionPromise<T> {
		return transactionPromise((summary) =>
			this.#retryTransaction(summary, optionsOrCallback, callback)
		)
	}

	async #retryTransaction<T>(
		summary: TransactionSummary,
		optionsOrCallback:
			| TransactionOptions
			| ((transaction: Transaction, signal: AbortSignal) => Promise<T>),
		callback?: (transaction: Transaction, signal: AbortSignal) => Promise<T>
	): Promise<T> {
		if (typeof optionsOrCallback === 'function' && callback !== undefined)
			throw new TypeError('Use retryTransaction(options, callback).')
		let options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
		let caller = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
		if (typeof caller !== 'function')
			throw new TypeError('retryTransaction() requires an async callback.')
		validateOperation(options)
		let isolation = options.isolation ?? 'serializableReadWrite'
		if (!transactionModes.includes(isolation))
			throw new TypeError('Unsupported transaction isolation.')
		return transactionCh.tracePromise(
			() =>
				this.#run(options, async (attempt) => {
					let rpc = this.#driver.createClient(QueryServiceDefinition, attempt.nodeId)
					let signal = attempt.signal
					let begin = await beginCh
						.tracePromise(
							() =>
								rpc.beginTransaction(
									{
										sessionId: attempt.sessionId,
										txSettings: { txMode: { case: isolation, value: {} } },
									},
									{ signal }
								),
							{
								driver: this.#driver.identity,
								sessionId: attempt.sessionId,
								nodeId: attempt.nodeId,
								isolation,
							}
						)
						.catch((error) => {
							attempt.invalidate()
							throw error
						})
					if (begin.status !== Status.SUCCESS) {
						if (fatalSessionStatus(begin.status)) attempt.invalidate()
						throw new YDBError(begin.status, begin.issues)
					}
					if (!begin.txMeta?.id) {
						attempt.invalidate()
						throw new Error('BeginTransaction returned no transaction ID.')
					}
					attempt.transactionId = begin.txMeta.id
					let context = {
						driver: this.#driver.identity,
						sessionId: attempt.sessionId,
						nodeId: attempt.nodeId,
						txId: attempt.transactionId,
					}
					let committed = false
					let failed = false
					let failure: unknown
					let result: T | undefined
					try {
						attempt.check()
						let transaction = transactionScope(attempt, summary, isolation)
						this.#transactions.add(transaction)
						result = await abortable(
							attempt.cancellationSignal,
							Promise.resolve(caller(transaction, signal))
						)
						attempt.assertConsumed()
						attempt.check()
						await Promise.all(
							// Capture synchronous throws so every started hook remains observed.
							attempt.takeCommitHooks().map(async (hook) => {
								await abortable(
									attempt.cancellationSignal,
									Promise.resolve(hook(signal))
								)
							})
						)
						attempt.assertConsumed()
						attempt.check()
						attempt.seal()
						let response = await commitCh
							.tracePromise(
								() =>
									rpc.commitTransaction(
										{
											sessionId: attempt.sessionId,
											txId: attempt.transactionId,
										},
										{ signal }
									),
								context
							)
							.catch((error) => {
								attempt.invalidate()
								throw error
							})
						if (response.status !== Status.SUCCESS) {
							if (fatalSessionStatus(response.status)) attempt.invalidate()
							throw new CommitError(
								'Transaction commit failed.',
								new YDBError(response.status, response.issues)
							)
						}
						committed = true
						attempt.committed = true
						if (response.commitTimestamp) {
							summary.commitTimestamp = new VirtualTimestamp(
								response.commitTimestamp,
								this.#driver.identity
							)
						}
					} catch (cause) {
						attempt.seal()
						let error = attempt.failure(cause)
						failed = true
						failure = error
						if (!this.signal.aborted) {
							let cleanupErrors: unknown[] = []
							try {
								await Promise.all(
									attempt.rollbackHooks.map(async (hook) => {
										await abortable(
											attempt.cancellationSignal,
											Promise.resolve(hook(error, signal))
										)
									})
								)
							} catch (cleanupError) {
								cleanupErrors.push(cleanupError)
							}
							using cleanup = linkSignals(this.signal, AbortSignal.timeout(5000))
							await rollbackCh
								.tracePromise(
									() =>
										rpc.rollbackTransaction(
											{
												sessionId: attempt.sessionId,
												txId: attempt.transactionId,
											},
											{ signal: cleanup.signal }
										),
									context
								)
								.then(
									(response) => {
										if (response.status !== Status.SUCCESS) attempt.invalidate()
										return undefined
									},
									() => attempt.invalidate()
								)
							if (cleanupErrors.length)
								failure = new AggregateError(
									[error, ...cleanupErrors],
									'Transaction and rollback hooks failed.'
								)
						}
					} finally {
						if (!this.signal.aborted) {
							try {
								await Promise.all(
									attempt.closeHooks.map(async (hook) => {
										await abortable(
											attempt.cancellationSignal,
											Promise.resolve(hook(committed, signal))
										)
									})
								)
							} catch (error) {
								if (failed)
									failure = new AggregateError(
										[failure, error],
										'Transaction and close hooks failed.'
									)
								else {
									failed = true
									failure = error
								}
							}
						}
					}
					if (failed) {
						if (committed) throw new TransactionCompletionError(failure)
						throw failure
					}
					return result as T
				}),
			{ driver: this.#driver.identity, isolation, idempotent: options.idempotent ?? false }
		)
	}

	#acquire(signal: AbortSignal) {
		return sessionAcquireCh.tracePromise(() => this.#pool.acquire(signal), {
			driver: this.#driver.identity,
		})
	}

	async #run<T>(
		options: OperationOptions,
		callback: (attempt: Attempt) => Promise<T>
	): Promise<T> {
		validateOperation(options)
		options = { ...options, ...(options.retry ? { retry: { ...options.retry } } : {}) }
		using lifetime = linkSignals(this.signal, options.signal, timeoutSignal(options))
		this.#pool.beginOperation()
		let currentAttempt: Attempt | undefined
		try {
			await this.#driver.ready(lifetime.signal)
			return await retry(
				{
					...defaultRetryConfig,
					...options.retry,
					signal: lifetime.signal,
					idempotent: options.idempotent ?? false,
					...(options.onRetry ? { onRetry: options.onRetry } : {}),
					retry: (error, idempotent) =>
						isRetryableError(error, idempotent) ||
						(error instanceof SessionAbortedError && idempotent),
				},
				async (signal) => {
					this.#pool.beginOperation(true)
					try {
						using lease = await this.#acquire(signal)
						using linked = linkSignals(signal, lease.signal)
						let attempt = new Attempt(
							this.#driver,
							lease.session,
							linked.signal,
							signal,
							options.idempotent ?? false
						)
						currentAttempt = attempt

						using scope = new AttemptScope(this)
						try {
							try {
								attempt.check()
								let result = await abortable(
									this.signal,
									scope.run(callback, attempt)
								)

								if (!attempt.committed) attempt.assertConsumed()
								return result
							} finally {
								await attempt.finish()
							}
						} catch (error) {
							throw attempt.failure(error)
						}
					} finally {
						this.#pool.endOperation(true)
					}
				}
			)
		} catch (error) {
			if (error instanceof TransactionCompletionError) throw error
			if (currentAttempt?.committed) throw new TransactionCompletionError(error)
			if (lifetime.signal.aborted) throw cancellationError(error)
			throw error
		} finally {
			this.#pool.endOperation()
		}
	}
}

function fatalSessionStatus(status: Status): boolean {
	return (
		status === Status.BAD_SESSION ||
		status === Status.SESSION_EXPIRED ||
		status === Status.INTERNAL_ERROR
	)
}

function tracedParts<T>(
	source: AsyncIterable<T>,
	enter: ReturnType<typeof AsyncLocalStorage.snapshot>
): AsyncIterable<T> {
	return {
		[Symbol.asyncIterator]() {
			let iterator = source[Symbol.asyncIterator]()
			return {
				next: () => enter(() => iterator.next()),
				return: () =>
					enter(
						() =>
							iterator.return?.() ?? Promise.resolve({ done: true, value: undefined })
					),
			}
		},
	}
}

async function* readQuery<Row>(
	driver: Driver,
	session: Session,
	prepared: PreparedQuery,
	signal: AbortSignal,
	idempotent: boolean
): AsyncGenerator<QueryPart<Row>, QuerySummary> {
	// oxlint-disable-next-line no-underscore-dangle
	using _claim = session.claim()
	let { text, bytes, options } = prepared
	let rpc = driver.createClient(encodedQueryService, session.nodeId)
	let summary: QuerySummary = {}
	let columns = new Map<number, readonly Column[]>()
	let finished = false
	let serverError: YDBError | undefined
	let observerError: MetadataObserverError | undefined
	let context: ExecuteContext = {
		driver: driver.identity,
		text,
		sessionId: session.id,
		nodeId: session.nodeId,
		idempotent,
		isolation: options.isolation ?? 'implicit',
	}
	let done: PromiseWithResolvers<void> | undefined
	let traced: Promise<void> | undefined
	let enter: ReturnType<typeof AsyncLocalStorage.snapshot> | undefined
	// Some runtimes expose subscriber flags only on the individual channels.
	if (
		executeCh.hasSubscribers ||
		executeCh.start.hasSubscribers ||
		executeCh.end.hasSubscribers ||
		executeCh.asyncStart.hasSubscribers ||
		executeCh.asyncEnd.hasSubscribers ||
		executeCh.error.hasSubscribers
	) {
		done = Promise.withResolvers<void>()
		let promise = done.promise
		traced = executeCh.tracePromise(() => {
			enter = AsyncLocalStorage.snapshot()
			return promise
		}, context)
		void traced.catch(() => {})
	}
	try {
		let commitTimestamp: ExecuteQueryResponsePart['commitTimestamp']
		let stream = rpc.executeQuery([session.encodedId, bytes], {
			signal,
			onTrailer: (metadata) => {
				summary.metadata = metadata
				if (!signal.aborted && options.onMetadata) {
					try {
						options.onMetadata(metadata)
					} catch (cause) {
						observerError = new MetadataObserverError(cause)
					}
				}
			},
		})
		for await (let part of enter ? tracedParts(stream, enter) : stream) {
			signal.throwIfAborted()
			if (part.status !== Status.SUCCESS) {
				serverError = new YDBError(part.status, part.issues)
				continue
			}
			if (serverError) continue
			// Only the final part carries a commit position, including when YQL chose the mode.
			commitTimestamp = part.commitTimestamp
			// Trailers can arrive before buffered parts. Drain to EOF to verify the final status.
			if (observerError) continue
			if (part.execStats) summary.stats = part.execStats
			if (!part.resultSet) continue
			let index = Number(part.resultSetIndex)
			if (!Number.isSafeInteger(index) || index < 0)
				throw new Error('Invalid result set index.')
			if (part.resultSet.columns.length) columns.set(index, part.resultSet.columns)
			let schema = columns.get(index) ?? part.resultSet.columns
			let rows: Row[] = []
			for (let values of part.resultSet.rows) {
				if (values.items.length !== schema.length)
					throw new Error('Result row does not match its columns.')
				let row: any = options.rowMode === 'array' ? [] : createObjectRow(options)
				for (let i = 0; i < schema.length; i++) {
					let column = schema[i]!
					let wire = values.items[i]!
					let value = options.raw ? wire : decodeCell(wire, column.type!)
					if (options.rowMode === 'array') row.push(value)
					else if (column.name === '__proto__') {
						Object.defineProperty(row, column.name, {
							value,
							enumerable: true,
							writable: true,
							configurable: true,
						})
					} else row[column.name] = value
				}
				rows.push(row)
			}
			yield {
				resultSetIndex: index,
				columns: schema,
				rows,
				truncated: part.resultSet.truncated,
			}
		}
		finished = true
		if (serverError) {
			if (fatalSessionStatus(serverError.code)) session.invalidate()
			throw serverError
		}
		if (commitTimestamp)
			summary.commitTimestamp = new VirtualTimestamp(commitTimestamp, driver.identity)
		if (observerError) {
			if (summary.commitTimestamp) observerError.commitTimestamp = summary.commitTimestamp
			throw observerError
		}
		done?.resolve()
		return summary
	} catch (error) {
		let reason = !finished && signal.aborted ? signal.reason : error
		done?.reject(reason)
		throw reason
	} finally {
		if (!finished) {
			// Cancelling ExecuteQuery does not prove the server is idle. Closing Attach retires its session.
			session.invalidate()
			done?.reject(
				signal.aborted ? signal.reason : new Error('Query stream closed before completion.')
			)
		}
		await traced?.catch(() => {})
	}
}
