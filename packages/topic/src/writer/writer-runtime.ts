import { create } from '@bufbuild/protobuf'
import {
	Codec,
	StreamWriteMessage_WriteRequestSchema,
	TransactionIdentitySchema,
} from '@ydbjs/api/topic'
import type { Driver } from '@ydbjs/core'
import { loggers } from '@ydbjs/debug'
import { type MachineRuntime, createMachineRuntime } from '@ydbjs/fsm'

import { type InitParams, type TransportOutput, WriterTransport } from './transport.js'
import type { TopicWriterOptions } from './types.js'
import {
	type GlobalTimerName,
	MAX_BATCH_BYTES,
	type WriterCtx,
	type WriterEffect,
	type WriterEvent,
	type WriterOutput,
	type WriterState,
	createWriterCtx,
	releaseState,
	writerTransition,
} from './writer-state.js'

// Watchdog for a connect that never produces an init response.
let DEFAULT_START_TIMEOUT_MS = 30_000
// Single source of the option defaults — the facade imports these for its
// diagnostics config snapshot, so the published effective config cannot drift.
export const DEFAULT_MAX_BUFFER_BYTES = 256n * 1024n * 1024n
export const DEFAULT_MAX_INFLIGHT_COUNT = 1000
export const DEFAULT_FLUSH_INTERVAL_MS = 1000
export const DEFAULT_UPDATE_TOKEN_INTERVAL_MS = 60_000
export const DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 30_000
export const DEFAULT_RECOVERY_WINDOW_MS = Infinity
let BACKOFF_BASE_MS = 50
let BACKOFF_MAX_MS = 30_000

// I/O handles and config — visible to effect handlers only, never to the transition.
type WriterEnv = {
	// I/O
	transport: WriterTransport
	txIdentity?: { id: string; session: string }

	// timer durations (ms)
	flushIntervalMs: number
	updateTokenIntervalMs: number
	gracefulShutdownTimeoutMs: number

	// Keyed by GlobalTimerName — string-keyed like the reader, whose keys also
	// carry a partition suffix (the writer has no partition timers).
	timers: Map<string, ReturnType<typeof setTimeout>>
}

type FullCtx = WriterCtx & WriterEnv

export type WriterRuntime = {
	machine: MachineRuntime<WriterState, WriterCtx, WriterEvent, WriterOutput>
}

let timerEvent = function timerEvent(which: GlobalTimerName): WriterEvent {
	switch (which) {
		case 'start_timeout':
			return { type: 'writer.timer.start_timeout' }
		case 'retry_backoff':
			return { type: 'writer.timer.retry_backoff' }
		case 'recovery_window':
			return { type: 'writer.timer.recovery_window' }
		case 'flush_tick':
			return { type: 'writer.timer.flush_tick' }
		case 'update_token':
			return { type: 'writer.timer.update_token' }
		case 'graceful_timeout':
			return { type: 'writer.timer.graceful_timeout' }
	}
}

// Equal-jitter exponential backoff: half fixed, half random in [d/2, d].
let backoffDelay = function backoffDelay(attempts: number): number {
	let capped = Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_MAX_MS)
	return Math.round(capped / 2 + Math.random() * (capped / 2))
}

let delayFor = function delayFor(ctx: FullCtx, which: GlobalTimerName): number {
	switch (which) {
		case 'start_timeout':
			return DEFAULT_START_TIMEOUT_MS
		case 'retry_backoff':
			return ctx.retryDelayMs ?? backoffDelay(ctx.attempts)
		case 'recovery_window':
			return ctx.recoveryWindowMs
		case 'flush_tick':
			return ctx.flushIntervalMs
		case 'update_token':
			return ctx.updateTokenIntervalMs
		case 'graceful_timeout':
			return ctx.gracefulShutdownTimeoutMs
	}
}

let clearTimerByKey = function clearTimerByKey(ctx: FullCtx, key: string): void {
	let handle = ctx.timers.get(key)
	if (handle) {
		clearTimeout(handle)
		ctx.timers.delete(key)
	}
}

// `dbg` carries low-frequency lifecycle (connect, start); the per-event / per-batch
// trace goes to `evdbg` so enabling `ydb:topic:writer` doesn't flood with the
// per-message send/transition noise — opt into it with `ydb:topic:writer:event`.
let dbg = loggers.topic.extend('writer')
let evdbg = dbg.extend('event')

let mapTransportOutput = function mapTransportOutput(output: TransportOutput): WriterEvent | null {
	evdbg.log('transport → writer: %s', output.type)
	switch (output.type) {
		case 'transport.stream.init_response':
			return {
				type: 'writer.stream.init_response',
				sessionId: output.sessionId,
				lastSeqNo: output.lastSeqNo,
				...(output.partitionId !== undefined && { partitionId: output.partitionId }),
				...(output.supportedCodecs !== undefined && {
					supportedCodecs: output.supportedCodecs,
				}),
			}
		case 'transport.stream.write_response':
			return { type: 'writer.stream.write_response', acks: output.acks }
		case 'transport.stream.token_response':
			return { type: 'writer.stream.token_response' }
		case 'transport.stream.disconnected':
			return {
				type: 'writer.stream.disconnected',
				...('error' in output ? { error: output.error } : {}),
			}
		default:
			return null
	}
}

let finalize = function finalize(ctx: FullCtx, reason: unknown): void {
	for (let handle of ctx.timers.values()) {
		clearTimeout(handle)
	}
	ctx.timers.clear()
	releaseState(ctx)
	ctx.transport.destroy(reason)
}

// Builds the writer FSM and binds its effects to real I/O: transport connect/send,
// timers with equal-jitter backoff, and transport-output → writer-event mapping.
// The returned machine is the only handle the facade drives; every side effect
// (sockets, timers, token refresh) fires from the effect handlers wired here.
export interface WriterPolicy {
	beforeConnect?: () => void
	softBufferLimit?: boolean
	allowManualSwitch?: boolean
	retryDelay?: (error: unknown) => number | undefined
}

export function createWriterRuntime(
	driver: Driver,
	options: TopicWriterOptions,
	policy?: WriterPolicy
): WriterRuntime {
	let initParams: InitParams = {
		path: options.topic,
		producerId: options.producer!,
		...(options.partitionId !== undefined && { partitionId: options.partitionId }),
		...(options.messageGroupId !== undefined && { messageGroupId: options.messageGroupId }),
	}

	let transport = new WriterTransport(driver, initParams)
	let codec = options.codec?.codec ?? Codec.RAW

	let env: WriterEnv = {
		// I/O
		transport,
		...(options.tx && {
			txIdentity: { id: options.tx.transactionId, session: options.tx.sessionId },
		}),

		// timer durations (ms)
		flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
		updateTokenIntervalMs: options.updateTokenIntervalMs ?? DEFAULT_UPDATE_TOKEN_INTERVAL_MS,
		gracefulShutdownTimeoutMs:
			options.gracefulShutdownTimeoutMs ?? DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,

		timers: new Map(),
	}

	let ctx = createWriterCtx(
		{
			maxInflightCount: options.maxInflightCount ?? DEFAULT_MAX_INFLIGHT_COUNT,
			maxBatchBytes: MAX_BATCH_BYTES,
			...(policy?.softBufferLimit && options.maxBufferBytes !== undefined
				? { flushBytes: options.maxBufferBytes }
				: {}),
		},
		{
			retryOnSchemeError: options.retryOnSchemeError ?? false,
			recoveryWindowMs: options.recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS,
			codec,
		}
	)

	if (policy?.retryDelay) ctx.retryDelay = policy.retryDelay
	if (policy?.allowManualSwitch) ctx.allowManualSwitch = true

	let retryAt = 0
	let machine = createMachineRuntime<
		WriterState,
		WriterCtx,
		WriterEnv,
		WriterEvent,
		WriterEffect,
		WriterOutput
	>({
		initialState: 'idle',
		ctx,
		env,
		// Wrap the pure transition to log each event and state change without
		// putting side effects in the transition itself.
		transition: (fullCtx, event, runtime) => {
			let result = writerTransition(fullCtx, event, runtime)
			if (evdbg.enabled) {
				evdbg.log('%s: %s → %s', event.type, runtime.state, result?.state ?? runtime.state)
			}
			return result
		},
		effects: {
			'writer.effect.transport.connect': (fullCtx, effect) => {
				dbg.log('connect (getLastSeqNo=%s)', effect.getLastSeqNo)
				policy?.beforeConnect?.()
				fullCtx.transport.connect(effect.getLastSeqNo)
			},

			'writer.effect.send.write_request': (fullCtx, effect) => {
				evdbg.log(
					'send write_request: %d messages (seqNo %s..%s)',
					effect.messages.length,
					effect.messages[0]?.seqNo,
					effect.messages[effect.messages.length - 1]?.seqNo
				)
				let request = create(StreamWriteMessage_WriteRequestSchema, {
					codec: fullCtx.codec,
					messages: effect.messages,
					...(fullCtx.txIdentity && {
						tx: create(TransactionIdentitySchema, fullCtx.txIdentity),
					}),
				})
				fullCtx.transport.sendBatch(request)
			},

			'writer.effect.send.update_token': (fullCtx) => {
				void fullCtx.transport.sendUpdateToken().catch(() => {
					// Token refresh failures surface as a stream error on the next write.
				})
			},

			'writer.effect.timer.schedule': (fullCtx, effect, runtime) => {
				let which = effect.which
				// The recovery window is armed once per reconnect saga.
				if (which === 'recovery_window' && fullCtx.timers.has('recovery_window')) {
					return
				}

				// A late hint may postpone the pending retry. Keep its original jitter
				// and leave the recovery deadline untouched.
				let pending = which === 'retry_backoff' && fullCtx.timers.has(which)
				let base = pending ? (fullCtx.retryDelayMs ?? 0) : delayFor(fullCtx, which)
				let delay = Math.max(base, effect.minimumDelayMs ?? 0)
				if (which === 'retry_backoff') {
					let next = performance.now() + delay
					if (pending && next <= retryAt) return
					retryAt = next
				}

				clearTimerByKey(fullCtx, which)

				let repeating = which === 'update_token' || which === 'flush_tick'
				let event = timerEvent(which)

				let handle = repeating
					? setInterval(() => runtime.dispatch(event), delay)
					: setTimeout(() => {
							fullCtx.timers.delete(which)
							runtime.dispatch(event)
						}, delay)

				handle.unref?.()
				fullCtx.timers.set(which, handle)
			},

			'writer.effect.timer.clear': (fullCtx, effect) => {
				clearTimerByKey(fullCtx, effect.which)
			},

			'writer.effect.finalize': (fullCtx, effect) => finalize(fullCtx, effect.reason),
		},
	})

	// Runtime faults bypass transition effects; resource ownership still ends here.
	machine.signal.addEventListener(
		'abort',
		() => finalize(ctx as FullCtx, machine.signal.reason),
		{
			once: true,
		}
	)

	// Route transport lifecycle events into the writer FSM.
	machine.ingest(transport.events, mapTransportOutput)

	dbg.log('starting writer on %s (producer=%s)', options.topic, options.producer)

	machine.dispatch({ type: 'writer.start' })

	return { machine }
}
