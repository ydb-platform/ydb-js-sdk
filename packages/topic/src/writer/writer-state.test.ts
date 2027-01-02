import { expect, test } from 'vitest'
import { create } from '@bufbuild/protobuf'

import { isRetryableTopicError } from '../retry.ts'
import type { TransitionRuntime } from '@ydbjs/fsm'
import { YDBError, attachRpcRetryInfo } from '@ydbjs/error'
import { IssueMessageSchema, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { ClientError, Status } from 'nice-grpc'

import { statusDetails, unsafeRetries } from '../../../../tests/grpc-status.ts'

import {
	type BufferedMessage,
	type WriterCtx,
	type WriterEffect,
	type WriterEvent,
	type WriterLimits,
	type WriterOutput,
	type WriterState,
	createWriterCtx,
	writerTransition,
} from './writer-state.ts'

let limits: WriterLimits = {
	maxInflightCount: 1000,
	maxBatchBytes: 48n * 1024n * 1024n,
}

let ctxWith = function ctxWith(overrides: Partial<WriterCtx> = {}): WriterCtx {
	let ctx = { ...createWriterCtx(limits), ...overrides }
	ctx.unsentBytes = ctx.messages
		.slice(ctx.inflightCount)
		.reduce((sum, message) => sum + BigInt(message.data.length), 0n)
	return ctx
}

let msg = function msg(byte: number, seqNo = 0n): BufferedMessage {
	return {
		data: new Uint8Array([byte]),
		uncompressedSize: 1n,
		bufferedSize: 1n,
		seqNo,
		createdAt: new Date(0),
	}
}

type Driven = {
	state: WriterState
	effects: WriterEffect[]
	emitted: WriterOutput[]
	dispatched: WriterEvent[]
	ctx: WriterCtx
}

let drive = function drive(state: WriterState, event: WriterEvent, ctx: WriterCtx): Driven {
	let emitted: WriterOutput[] = []
	let dispatched: WriterEvent[] = []
	let runtime: TransitionRuntime<WriterState, WriterEvent, WriterOutput> = {
		state,
		signal: new AbortController().signal,
		emit: (out) => emitted.push(out),
		dispatch: (evt) => dispatched.push(evt),
	}

	let result = writerTransition(ctx, event, runtime)

	return {
		state: result?.state ?? state,
		effects: result?.effects ?? [],
		emitted,
		dispatched,
		ctx,
	}
}

let effectTypes = function effectTypes(effects: WriterEffect[]): string[] {
	return effects.map((effect) => effect.type)
}

test('checks batch readiness with linear work while small writes accumulate', () => {
	let count = 1000
	let ctx = ctxWith({ limits: { ...limits, maxInflightCount: count } })
	let sizeReads = 0
	let sent: WriterEffect[] = []
	for (let i = 0; i < count; i++) {
		let message = msg(i)
		let payload = message.data
		Object.defineProperty(message, 'data', {
			get() {
				sizeReads++
				return payload
			},
		})
		drive('ready', { type: 'writer.write', message }, ctx)
		let result = drive('ready', { type: 'writer.pump' }, ctx)
		sent.push(...result.effects)
		expect(result.effects).toHaveLength(Number(i === count - 1))
	}
	expect(sent).toHaveLength(1)
	expect(sent[0]).toMatchObject({
		type: 'writer.effect.send.write_request',
		messages: { length: count },
	})
	expect(ctx.inflightCount).toBe(count)
	expect(sizeReads).toBeLessThanOrEqual(count * 3)
})

// Drive to ready with two unacked in-flight messages (seqNos 1, 2).
let readyWithInflight = function readyWithInflight(): WriterCtx {
	let ctx = ctxWith()
	drive('idle', { type: 'writer.write', message: msg(1) }, ctx)
	drive('idle', { type: 'writer.write', message: msg(2) }, ctx)
	drive('idle', { type: 'writer.start' }, ctx)
	drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 0n },
		ctx
	)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	expect(ctx.inflightCount).toBe(2)
	return ctx
}

// ── error classification ────────────────────────────────────────────────────────

test('classifies a missing error as retryable', () => {
	expect(isRetryableTopicError(undefined)).toBe(true)
})

test('classifies UNAVAILABLE as retryable', () => {
	expect(isRetryableTopicError(new YDBError(StatusIds_StatusCode.UNAVAILABLE, []))).toBe(true)
})

test('classifies conditionally-retryable SESSION_EXPIRED as retryable for idempotent writes', () => {
	expect(isRetryableTopicError(new YDBError(StatusIds_StatusCode.SESSION_EXPIRED, []))).toBe(true)
})

test('classifies SCHEME_ERROR as fatal', () => {
	expect(isRetryableTopicError(new YDBError(StatusIds_StatusCode.SCHEME_ERROR, []))).toBe(false)
})

test('classifies SCHEME_ERROR as retryable when retryOnSchemeError is set', () => {
	expect(isRetryableTopicError(new YDBError(StatusIds_StatusCode.SCHEME_ERROR, []), true)).toBe(
		true
	)
})

test('classifies a server frame-cap rejection as fatal', () => {
	let error = new ClientError(
		'/Ydb.Topic.V1.TopicService/StreamWrite',
		Status.RESOURCE_EXHAUSTED,
		'Received message larger than max (66060326 vs. 64000000)'
	)
	expect(isRetryableTopicError(error)).toBe(false)
})

test('classifies a client send-cap rejection as fatal', () => {
	let error = new ClientError(
		'/Ydb.Topic.V1.TopicService/StreamWrite',
		Status.RESOURCE_EXHAUSTED,
		'Attempted to send message with a size larger than 67108864'
	)
	expect(isRetryableTopicError(error)).toBe(false)
})

test('classifies a throttling RESOURCE_EXHAUSTED as retryable', () => {
	// Same gRPC code as the size rejections — only a size complaint is fatal.
	let error = new ClientError(
		'/Ydb.Topic.V1.TopicService/StreamWrite',
		Status.RESOURCE_EXHAUSTED,
		'Too many pending requests'
	)
	expect(isRetryableTopicError(error)).toBe(true)
})

test('classifies an unknown error as fatal', () => {
	expect(isRetryableTopicError(new Error('message is larger than max allowed'))).toBe(false)
})

// ── idle ────────────────────────────────────────────────────────────────────────

test('connects with getLastSeqNo on start', () => {
	let d = drive('idle', { type: 'writer.start' }, ctxWith())

	expect(d.state).toBe('connecting')
	let connect = d.effects.find((e) => e.type === 'writer.effect.transport.connect')
	expect(connect).toEqual({ type: 'writer.effect.transport.connect', getLastSeqNo: true })
	expect(effectTypes(d.effects)).toContain('writer.effect.timer.schedule')
})

test('buffers a write received before connecting', () => {
	let ctx = ctxWith()
	let d = drive('idle', { type: 'writer.write', message: msg(1) }, ctx)

	expect(d.state).toBe('idle')
	expect(d.ctx.messages.length - d.ctx.inflightCount).toBe(1)
	expect(d.ctx.messages[0]?.seqNo).toBe(0n)
})

test('retains the user sequence number while buffering', () => {
	let ctx = ctxWith()
	drive('idle', { type: 'writer.write', message: msg(1, 5n) }, ctx)

	expect(ctx.lastSeqNo).toBe(5n)
})

// ── connecting → ready (init + seqno recovery) ──────────────────────────────────

test('recovers the server high-water mark on first init in auto mode', () => {
	let ctx = ctxWith()
	let d = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 42n },
		ctx
	)

	expect(d.state).toBe('ready')
	expect(d.ctx.lastSeqNo).toBe(42n)
	expect(d.ctx.hasEverConnected).toBe(true)
	let session = d.emitted.find((o) => o.type === 'writer.session')
	expect(session).toMatchObject({ lastSeqNo: 42n, nextSeqNo: 43n })
	expect(d.dispatched).toContainEqual({ type: 'writer.pump' })
})

test('does not overwrite user seqNo with server value in manual mode', () => {
	let ctx = ctxWith()
	drive('connecting', { type: 'writer.write', message: msg(1, 5n) }, ctx)
	let d = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 100n },
		ctx
	)

	expect(d.ctx.lastSeqNo).toBe(5n)
})

test('resets the retry counter on successful init', () => {
	let ctx = ctxWith({ attempts: 4 })
	let d = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 0n },
		ctx
	)

	expect(d.ctx.attempts).toBe(0)
})

// ── auto seqNo assigned at send time ─────────────────────────────────────────────

test('assigns auto seqNos sequentially at send time', () => {
	let ctx = ctxWith({ lastSeqNo: 10n, hasEverConnected: true })
	// three buffered auto messages, unnumbered
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(3) }, ctx)

	let d = drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let batch = d.effects.find((e) => e.type === 'writer.effect.send.write_request')
	expect(
		batch &&
			batch.type === 'writer.effect.send.write_request' &&
			batch.messages.map((m) => m.seqNo)
	).toEqual([11n, 12n, 13n])
	expect(d.ctx.inflightCount).toBe(3)
	expect(d.ctx.messages.length - d.ctx.inflightCount).toBe(0)
	expect(d.ctx.lastSeqNo).toBe(13n)
})

test('does not send when the inflight window is full', () => {
	let ctx = ctxWith({
		hasEverConnected: true,
		limits: { ...limits, maxInflightCount: 1 },
	})
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)

	let first = drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	expect(first.ctx.inflightCount).toBe(1)

	let second = drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	expect(
		second.effects.find((e) => e.type === 'writer.effect.send.write_request')
	).toBeUndefined()
	expect(second.ctx.messages.length - second.ctx.inflightCount).toBe(1)
})

// ── acknowledgements ─────────────────────────────────────────────────────────────

test('moves acknowledged messages out of the inflight window', () => {
	let ctx = ctxWith({ hasEverConnected: true, lastSeqNo: 0n })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let d = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 1n, status: 'written', offset: 0n },
				{ seqNo: 2n, status: 'written', offset: 1n },
			],
		},
		ctx
	)

	expect(d.ctx.inflightCount).toBe(0)
	let acks = d.emitted.find((o) => o.type === 'writer.acknowledgments')
	expect(acks?.acknowledgments.get(1n)).toBe('written')
	// Two 1-byte messages left the window — reported so the facade can free budget.
	expect(acks?.freedBufferBytes).toBe(2n)
})

test('reclaims metadata only once', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let message = { ...msg(1), metadataItems: { trace: new Uint8Array(4) }, bufferedSize: 10n }
	drive('ready', { type: 'writer.write', message }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	let response: WriterEvent = {
		type: 'writer.stream.write_response',
		acks: [{ seqNo: 1n, status: 'written' }],
	}

	let acknowledged = drive('ready', response, ctx)
	expect(acknowledged.emitted).toContainEqual({
		type: 'writer.acknowledgments',
		acknowledgments: new Map([[1n, 'written']]),
		freedBufferBytes: 10n,
	})
	expect(ctx.messages).toHaveLength(0)

	let duplicate = drive('ready', response, ctx)
	expect(duplicate.emitted).toEqual([])
})

test('acknowledges only the contiguous prefix on a non-prefix ack set', () => {
	// Defensive: if the head is unacked, tail acks must not leave the window or fire
	// callbacks early — nothing is emitted until the head is acked.
	let ctx = ctxWith({ hasEverConnected: true, lastSeqNo: 0n })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(3) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let d = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 2n, status: 'written' },
				{ seqNo: 3n, status: 'written' },
			],
		},
		ctx
	)

	expect(d.ctx.inflightCount).toBe(3)
	expect(d.emitted.find((o) => o.type === 'writer.acknowledgments')).toBeUndefined()
})

// ── flush ────────────────────────────────────────────────────────────────────────

test('flushes immediately when nothing is pending', () => {
	let ctx = ctxWith({ hasEverConnected: true, lastSeqNo: 7n })
	let d = drive('ready', { type: 'writer.flush', requestId: 1 }, ctx)

	let flushed = d.emitted.find((o) => o.type === 'writer.flushed')
	expect(flushed).toEqual({ type: 'writer.flushed', requestId: 1, lastSeqNo: 7n })
})

test('emits flushed once the buffer drains after a flush request', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	drive('ready', { type: 'writer.flush', requestId: 1 }, ctx)
	expect([...ctx.flushes.values()]).toEqual([1])

	let d = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 1n, status: 'written' }] },
		ctx
	)

	expect(d.emitted.find((o) => o.type === 'writer.flushed')).toBeDefined()
	expect(d.ctx.flushes.size).toBe(0)
})

// ── reconnect ────────────────────────────────────────────────────────────────────

test.for(unsafeRetries)(
	'a custom writer policy cannot replay $details after $delay ms with floor $seconds',
	({ details, seconds, delay }) => {
		let ctx = ctxWith({ hasEverConnected: true, retryDelay: () => delay })
		let error = new ClientError('/topic', Status.RESOURCE_EXHAUSTED, details)
		if (seconds !== null) attachRpcRetryInfo(error, statusDetails(2006, seconds, 0))
		let d = drive('ready', { type: 'writer.stream.disconnected', error }, ctx)
		expect(d.state).toBe('errored')
		expect(d.emitted).toContainEqual({ type: 'writer.error', error })
	}
)

test('carries the server delay on the writer reconnect timer', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let error = new ClientError('/topic', Status.RESOURCE_EXHAUSTED, 'busy')
	attachRpcRetryInfo(error, statusDetails(2005))
	let disconnect = drive('ready', { type: 'writer.stream.disconnected', error }, ctx)
	expect(disconnect.effects).toContainEqual({
		type: 'writer.effect.timer.schedule',
		which: 'retry_backoff',
		minimumDelayMs: 1251,
	})
})

test('reconnects on a retryable stream disconnect', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive(
		'ready',
		{
			type: 'writer.stream.disconnected',
			error: new YDBError(StatusIds_StatusCode.UNAVAILABLE, []),
		},
		ctx
	)

	expect(d.state).toBe('reconnecting')
	expect(effectTypes(d.effects)).toContain('writer.effect.timer.schedule')
})

test('fails terminally on a non-retryable stream disconnect', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let error = new YDBError(StatusIds_StatusCode.SCHEME_ERROR, [])
	let d = drive('ready', { type: 'writer.stream.disconnected', error }, ctx)

	expect(d.state).toBe('errored')
	expect(d.emitted.find((o) => o.type === 'writer.error')).toEqual({
		type: 'writer.error',
		error,
	})
})

test.each<WriterState>(['connecting', 'ready', 'reconnecting'])(
	'fails terminally on producer takeover while %s',
	(state) => {
		let error = new YDBError(StatusIds_StatusCode.SESSION_EXPIRED, [
			create(IssueMessageSchema, {
				issueCode: 500004,
				severity: 1,
				message:
					'status is not ok: ownership session is killed by another session with id producer|session_1 partition id 0',
			}),
		])
		let ctx = ctxWith({ hasEverConnected: state !== 'connecting' })

		let d = drive(state, { type: 'writer.stream.disconnected', error }, ctx)

		expect(d.state).toBe('errored')
		expect(d.emitted).toEqual([
			{ type: 'writer.error', error },
			{ type: 'writer.closed', reason: error },
		])
		expect(d.effects).toEqual([{ type: 'writer.effect.finalize', reason: error }])
		expect(ctx.lastError).toBe(error)
	}
)

test.each([
	{
		name: 'ordinary expired ownership',
		code: StatusIds_StatusCode.SESSION_EXPIRED,
		issueCode: 500004,
		message: 'status is not ok: ReserveRequest from dead ownership session',
	},
	{
		name: 'takeover text inside a producer id',
		code: StatusIds_StatusCode.SESSION_EXPIRED,
		issueCode: 500004,
		message:
			'status is not ok: new GetOwnership request needed for owner ownership session is killed by another session with id producer',
	},
	{
		name: 'another issue code',
		code: StatusIds_StatusCode.SESSION_EXPIRED,
		issueCode: 500000,
		message:
			'status is not ok: ownership session is killed by another session with id producer|session_1 partition id 0',
	},
	{
		name: 'another status',
		code: StatusIds_StatusCode.UNAVAILABLE,
		issueCode: 500004,
		message:
			'status is not ok: ownership session is killed by another session with id producer|session_1 partition id 0',
	},
])('retries $name without treating it as producer takeover', ({ code, issueCode, message }) => {
	let error = new YDBError(code, [
		create(IssueMessageSchema, { issueCode, message, severity: 1 }),
	])
	let states: WriterState[] = ['connecting', 'ready']

	for (let state of states) {
		let ctx = ctxWith({ hasEverConnected: state === 'ready' })
		let d = drive(state, { type: 'writer.stream.disconnected', error }, ctx)

		expect(d.state).toBe('reconnecting')
		expect(d.emitted).toEqual([{ type: 'writer.reconnecting', attempt: 0, error }])
		expect(d.effects).toContainEqual({
			type: 'writer.effect.timer.schedule',
			which: 'retry_backoff',
		})
	}
})

test('reconnects without getLastSeqNo after backoff elapses', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive('reconnecting', { type: 'writer.timer.retry_backoff' }, ctx)

	expect(d.state).toBe('connecting')
	let connect = d.effects.find((e) => e.type === 'writer.effect.transport.connect')
	expect(connect).toEqual({ type: 'writer.effect.transport.connect', getLastSeqNo: false })
	expect(d.ctx.attempts).toBe(1)
})

test('re-requests last_seq_no on retry when it was never recovered', () => {
	// If the first connect never produced an init, a retry must still request
	// last_seq_no — otherwise auto seqNos resume at 0 and collide with persisted ones.
	let ctx = ctxWith({ hasEverConnected: false })
	let d = drive('reconnecting', { type: 'writer.timer.retry_backoff' }, ctx)

	expect(d.state).toBe('connecting')
	let connect = d.effects.find((e) => e.type === 'writer.effect.transport.connect')
	expect(connect).toEqual({ type: 'writer.effect.transport.connect', getLastSeqNo: true })
})

test('recovers a late init that arrives in the reconnecting state', () => {
	// start_timeout can fire just before a slow init is dequeued, leaving the writer
	// in reconnecting with the stream still open — the init must still be honored.
	let ctx = ctxWith({})
	let d = drive(
		'reconnecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 42n },
		ctx
	)

	expect(d.state).toBe('ready')
	expect(d.ctx.lastSeqNo).toBe(42n)
	expect(d.ctx.hasEverConnected).toBe(true)
})

test('resolves a pending flush when a reconnect init drains the window via dedup', () => {
	// Real reconnect path: YDB reports the persisted last_seq_no on init even when
	// get_last_seq_no is false (see tests/writer-protocol.test.ts), so a reconnect
	// whose init covers all inflight messages drains the window via dedup with NO
	// write_response. A pending flush must be resolved from the init path — else it
	// hangs forever, stalling any tx commit awaiting it.
	let ctx = ctxWith({ hasEverConnected: true, lastSeqNo: 0n })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	drive('ready', { type: 'writer.flush', requestId: 1 }, ctx)
	expect([...ctx.flushes.values()]).toEqual([1])

	let d = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's2', lastSeqNo: 2n },
		ctx
	)

	expect(d.emitted.find((o) => o.type === 'writer.flushed')).toEqual({
		type: 'writer.flushed',
		requestId: 1,
		lastSeqNo: 2n,
	})
	expect(d.ctx.flushes.size).toBe(0)
})

test('fails terminally when the recovery window expires', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive('reconnecting', { type: 'writer.timer.recovery_window' }, ctx)

	expect(d.state).toBe('errored')
})

test('fails terminally when the recovery window expires during a connect attempt', () => {
	// The window can elapse while retrying in `connecting`, not just `reconnecting`.
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive('connecting', { type: 'writer.timer.recovery_window' }, ctx)

	expect(d.state).toBe('errored')
})

test('resends unacked inflight and drops server-acked on reconnect init', () => {
	// two messages sent (seqNo 1,2); server persisted 1 only.
	let ctx = ctxWith({ hasEverConnected: true, lastSeqNo: 0n })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
	expect(ctx.inflightCount).toBe(2)

	let d = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's2', lastSeqNo: 1n },
		ctx
	)

	// seqNo 1 dropped (already written), seqNo 2 rewound into the buffer for resend.
	expect(d.ctx.inflightCount).toBe(0)
	expect(d.ctx.messages.length - d.ctx.inflightCount).toBe(1)
	let recovered = d.emitted.find((o) => o.type === 'writer.acknowledgments')
	expect(recovered?.acknowledgments.get(1n)).toBe('skipped')
	// The one server-acked message (1 byte) is reported as freed on recovery.
	expect(recovered?.freedBufferBytes).toBe(1n)
})

test('reclaims metadata for recovered messages and preserves the resend budget', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let first = { ...msg(1), metadataItems: { trace: new Uint8Array(4) }, bufferedSize: 10n }
	let second = { ...msg(2), metadataItems: { trace: new Uint8Array(6) }, bufferedSize: 12n }
	drive('ready', { type: 'writer.write', message: first }, ctx)
	drive('ready', { type: 'writer.write', message: second }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let recovered = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's2', lastSeqNo: 1n },
		ctx
	)
	expect(recovered.emitted).toContainEqual({
		type: 'writer.acknowledgments',
		acknowledgments: new Map([[1n, 'skipped']]),
		freedBufferBytes: 10n,
	})
	expect(ctx.messages).toEqual([second])
	expect(ctx.unsentBytes).toBe(1n)

	drive('ready', { type: 'writer.pump' }, ctx)
	let acknowledged = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 1n, status: 'skipped' },
				{ seqNo: 2n, status: 'written' },
			],
		},
		ctx
	)
	expect(acknowledged.emitted).toContainEqual({
		type: 'writer.acknowledgments',
		acknowledgments: new Map([[2n, 'written']]),
		freedBufferBytes: 12n,
	})
	expect(ctx.messages).toHaveLength(0)
})

// ── close / destroy ──────────────────────────────────────────────────────────────

test('closes immediately when nothing is pending', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive('ready', { type: 'writer.close' }, ctx)

	expect(d.state).toBe('closed')
	expect(d.emitted.find((o) => o.type === 'writer.closed')).toBeDefined()
	expect(effectTypes(d.effects)).toEqual(['writer.effect.finalize'])
})

test('drains before closing when messages are pending', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let d = drive('ready', { type: 'writer.close' }, ctx)
	expect(d.state).toBe('ready')

	let done = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 1n, status: 'written' }] },
		d.ctx
	)
	expect(done.state).toBe('closed')
})

test('does not arm the recovery window when reconnect is unbounded', () => {
	let ctx = ctxWith({ hasEverConnected: true }) // recoveryWindowMs defaults to Infinity
	let d = drive(
		'ready',
		{
			type: 'writer.stream.disconnected',
			error: new YDBError(StatusIds_StatusCode.UNAVAILABLE, []),
		},
		ctx
	)
	expect(d.state).toBe('reconnecting')
	expect(d.effects).not.toContainEqual({
		type: 'writer.effect.timer.schedule',
		which: 'recovery_window',
	})
})

test('arms the recovery window when reconnect is bounded', () => {
	let ctx = ctxWith({ hasEverConnected: true, recoveryWindowMs: 5000 })
	let d = drive(
		'ready',
		{
			type: 'writer.stream.disconnected',
			error: new YDBError(StatusIds_StatusCode.UNAVAILABLE, []),
		},
		ctx
	)
	expect(d.state).toBe('reconnecting')
	expect(d.effects).toContainEqual({
		type: 'writer.effect.timer.schedule',
		which: 'recovery_window',
	})
})

test('close during reconnect clears the stale recovery_window timer', () => {
	// A finite recoveryWindowMs armed the terminal deadline while reconnecting; entering
	// close must cancel it so it cannot cut the graceful drain short — close is bounded by
	// graceful_timeout, not recoveryWindowMs (mirrors the reader).
	let ctx = ctxWith({
		hasEverConnected: true,
		messages: [msg(1)],
	})
	let d = drive('reconnecting', { type: 'writer.close' }, ctx)
	expect(d.state).toBe('reconnecting')
	expect(ctx.closeRequested).toBe(true)
	expect(d.effects).toContainEqual({
		type: 'writer.effect.timer.clear',
		which: 'recovery_window',
	})
})

test('fails when the graceful timeout fires with undelivered messages', () => {
	let ctx = ctxWith({
		hasEverConnected: true,
		closeRequested: true,
		messages: [msg(1)],
	})
	let d = drive('ready', { type: 'writer.timer.graceful_timeout' }, ctx)

	// Undelivered messages on a forced shutdown is a flush failure, not a clean close.
	expect(d.state).toBe('errored')
	expect(d.emitted.find((o) => o.type === 'writer.error')).toBeDefined()
})

test('closes cleanly when the graceful timeout fires with nothing pending', () => {
	let ctx = ctxWith({ hasEverConnected: true, closeRequested: true })
	let d = drive('ready', { type: 'writer.timer.graceful_timeout' }, ctx)

	expect(d.state).toBe('closed')
})

test('destroys from any state, tearing down the transport', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	let d = drive('ready', { type: 'writer.destroy', reason: new Error('boom') }, ctx)

	expect(d.state).toBe('closed')
	expect(effectTypes(d.effects)).toEqual(['writer.effect.finalize'])
})

test('ignores events once closed', () => {
	let ctx = ctxWith()
	let d = drive('closed', { type: 'writer.write', message: msg(1) }, ctx)

	expect(d.state).toBe('closed')
	expect(d.ctx.messages.length - d.ctx.inflightCount).toBe(0)
})

// ── closing drain: init gate, acks, flush ───────────────────────────────────────

test('emits acknowledgments for acks landing during the closing drain', () => {
	// Regression: acks arriving while draining in closing must reach the facade
	// (onAck + freed byte budget), and the emission order is acks before closed so
	// the facade decrements the budget before writer.closed resets it (review WRITER-2).
	let ctx = readyWithInflight()
	let d = drive('ready', { type: 'writer.close' }, ctx)
	expect(d.state).toBe('ready')

	let partial = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 1n, status: 'written' }] },
		ctx
	)
	let acks = partial.emitted.find((o) => o.type === 'writer.acknowledgments')
	expect(acks?.freedBufferBytes).toBe(1n)
	expect(acks?.acknowledgments.get(1n)).toBe('written')
	expect(partial.state).toBe('ready')

	let final = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 2n, status: 'written' }] },
		ctx
	)
	let order = final.emitted.map((o) => o.type)
	expect(order.indexOf('writer.acknowledgments')).toBeGreaterThanOrEqual(0)
	expect(order.indexOf('writer.closed')).toBeGreaterThan(order.indexOf('writer.acknowledgments'))
	expect(final.state).toBe('closed')
})

test('orders recovered acks before flushed before closed on a mid-close reconnect dedup', () => {
	// A reconnect init whose dedup clears the window is the OTHER drain path: the
	// recovered 'skipped' acks must be surfaced and a flush pending during closing
	// must resolve before the terminal output — the facade resolves the flush waiter
	// on `flushed` before `closed` rejects the remainder (review WRITER-2 / WRITER-3).
	let ctx = readyWithInflight()
	drive('ready', { type: 'writer.close' }, ctx)
	drive('ready', { type: 'writer.flush', requestId: 1 }, ctx)
	drive('ready', { type: 'writer.stream.disconnected' }, ctx)

	let d = drive(
		'reconnecting',
		{ type: 'writer.stream.init_response', sessionId: 's2', lastSeqNo: 2n },
		ctx
	)

	expect(d.state).toBe('closed')
	expect(d.emitted.map((o) => o.type)).toEqual([
		'writer.acknowledgments',
		'writer.session',
		'writer.flushed',
		'writer.closed',
	])
	let acks = d.emitted.find((o) => o.type === 'writer.acknowledgments')
	expect(acks?.acknowledgments.get(1n)).toBe('skipped')
	expect(acks?.acknowledgments.get(2n)).toBe('skipped')
})

test('resolves a flush issued during closing when the ack drains the window', () => {
	// Regression: the closing state must serve writer.flush instead of dropping it —
	// otherwise the facade rejects with "Writer closed before flush completed" even
	// though the drain succeeds (review WRITER-3).
	let ctx = readyWithInflight()
	drive('ready', { type: 'writer.close' }, ctx)

	let f = drive('ready', { type: 'writer.flush', requestId: 1 }, ctx)
	expect(f.emitted.filter((o) => o.type === 'writer.flushed')).toHaveLength(0)

	let d = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 1n, status: 'written' },
				{ seqNo: 2n, status: 'written' },
			],
		},
		ctx
	)
	let order = d.emitted.map((o) => o.type)
	expect(order.indexOf('writer.flushed')).toBeGreaterThanOrEqual(0)
	expect(order.indexOf('writer.closed')).toBeGreaterThan(order.indexOf('writer.flushed'))
})

test('emits acknowledgments, flushed, closed in that order on the final closing ack', () => {
	// The exact emission order on the write_response drain path is load-bearing for
	// the facade (budget → flush waiter → terminal), see review WRITER-2 / WRITER-3.
	let ctx = ctxWith({
		hasEverConnected: true,
		closeRequested: true,
		lastSeqNo: 2n,
		messages: [msg(1, 1n), msg(2, 2n)],
		inflightCount: 2,
	})

	ctx.flushes.set(ctx.messages.at(-1)!, 1)

	let d = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 1n, status: 'written' },
				{ seqNo: 2n, status: 'written' },
			],
		},
		ctx
	)

	expect(d.state).toBe('closed')
	expect(d.emitted.map((o) => o.type)).toEqual([
		'writer.acknowledgments',
		'writer.flushed',
		'writer.closed',
	])
})

test('does not emit flushed on a clean closing drain when no flush was requested', () => {
	// Regression guard around the closing flush handler: no spurious writer.flushed.
	let ctx = ctxWith({
		hasEverConnected: true,
		closeRequested: true,
		lastSeqNo: 1n,
		messages: [msg(1, 1n)],
		inflightCount: 1,
	})

	let d = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 1n, status: 'written' }] },
		ctx
	)

	expect(d.state).toBe('closed')
	expect(d.emitted.map((o) => o.type)).toEqual(['writer.acknowledgments', 'writer.closed'])
})

test('reports each seqNo exactly once when a mid-close init dedups part of the window', () => {
	// Split drain across BOTH paths: the init dedups seqNo 1 ('skipped'), seqNo 2 is
	// rewound, resent, and acked by a write_response. Every seqNo must be reported
	// exactly once across all acknowledgment emissions — no double count of freed bytes.
	let ctx = ctxWith({
		hasEverConnected: true,
		closeRequested: true,
		lastSeqNo: 2n,
		messages: [msg(1, 1n), msg(2, 2n)],
		inflightCount: 2,
	})

	let seen: bigint[] = []
	let freed = 0n

	let init = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's2', lastSeqNo: 1n },
		ctx
	)
	for (let out of init.emitted) {
		if (out.type === 'writer.acknowledgments') {
			seen.push(...out.acknowledgments.keys())
			freed += out.freedBufferBytes
		}
	}
	expect(init.state).toBe('ready')

	// seqNo 2 was rewound into the buffer — resend it
	let pumped = drive('ready', { type: 'writer.pump' }, ctx)
	expect(pumped.effects.some((e) => e.type === 'writer.effect.send.write_request')).toBe(true)

	let acked = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 2n, status: 'written' }] },
		ctx
	)
	for (let out of acked.emitted) {
		if (out.type === 'writer.acknowledgments') {
			seen.push(...out.acknowledgments.keys())
			freed += out.freedBufferBytes
		}
	}

	expect(acked.state).toBe('closed')
	expect(seen.slice().sort((a, b) => (a < b ? -1 : 1))).toEqual([1n, 2n])
	expect(freed).toBe(2n) // one byte per message, counted once each
})

test('keeps pumping the close drain when the seqNo mark was already recovered', () => {
	// The init gate (review B1) must not suppress the normal connected close drain.
	let ctx = readyWithInflight()
	drive('ready', { type: 'writer.write', message: msg(3) }, ctx)
	let d = drive('ready', { type: 'writer.close' }, ctx)
	expect(d.state).toBe('ready')
	expect(d.dispatched).toContainEqual({ type: 'writer.pump' })

	let pumped = drive('ready', { type: 'writer.pump' }, ctx)
	let batch = pumped.effects.find((e) => e.type === 'writer.effect.send.write_request')
	expect(batch).toBeDefined()
	// Auto seqNo continues from the recovered mark, never from 0.
	expect(
		batch && batch.type === 'writer.effect.send.write_request' && batch.messages[0]!.seqNo
	).toBe(3n)
})

test('suppresses the close drain until the first init recovers the mark', () => {
	// Regression: `write(); close()` before the FIRST init must not push the message
	// with a seqNo fabricated from the unrecovered mark (0n) — a producer with
	// server-side history would get it deduplicated as already-written and close()
	// would resolve over silently lost data (review B1 / WRITER-1).
	let ctx = ctxWith()
	drive('idle', { type: 'writer.write', message: msg(1) }, ctx)
	drive('idle', { type: 'writer.start' }, ctx)
	let d = drive('connecting', { type: 'writer.close' }, ctx)
	expect(d.state).toBe('connecting')

	// The pump is gated — nothing is sent with a fabricated seqNo.
	let gated = drive('connecting', { type: 'writer.pump' }, ctx)
	expect(gated.effects).toEqual([])
	expect(ctx.messages[0]!.seqNo).toBe(0n)

	// The init lands mid-close: the server already has 41 messages. The never-sent
	// buffered message must not be reported as acknowledged/deduplicated locally…
	let init = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 41n },
		ctx
	)
	expect(init.state).toBe('ready')
	expect(init.emitted.filter((o) => o.type === 'writer.acknowledgments')).toHaveLength(0)
	expect(init.dispatched).toContainEqual({ type: 'writer.pump' })

	// …and the drain resumes numbering from the recovered mark.
	let pumped = drive('ready', { type: 'writer.pump' }, ctx)
	let batch = pumped.effects.find((e) => e.type === 'writer.effect.send.write_request')
	expect(batch).toBeDefined()
	expect(
		batch && batch.type === 'writer.effect.send.write_request' && batch.messages[0]!.seqNo
	).toBe(42n)
})

test('holds manual-seqNo messages until first init and sends them unrenumbered', () => {
	// The gate must not depend on seqNo mode: in manual mode the numbers are already
	// final, but the drain still must not race the first init (send-before-init is
	// undefined transport behavior; the gate is keyed on hasEverConnected only).
	let ctx = ctxWith()

	drive('idle', { type: 'writer.start' }, ctx)
	drive('connecting', { type: 'writer.write', message: msg(1, 7n) }, ctx)
	drive('connecting', { type: 'writer.write', message: msg(2, 9n) }, ctx)

	let closing = drive('connecting', { type: 'writer.close' }, ctx)
	expect(closing.state).toBe('connecting')

	// pump before init: gated, nothing on the wire
	let gated = drive('connecting', { type: 'writer.pump' }, ctx)
	expect(gated.effects).toHaveLength(0)
	expect(ctx.inflightCount).toBe(0)

	// init arrives (server has never seen this producer) — the drain resumes
	let init = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 0n },
		ctx
	)
	expect(init.state).toBe('ready')
	expect(init.dispatched).toContainEqual({ type: 'writer.pump' })

	let pumped = drive('ready', { type: 'writer.pump' }, ctx)
	let batch = pumped.effects.find((e) => e.type === 'writer.effect.send.write_request')
	expect(batch).toBeDefined()
	expect(
		batch &&
			batch.type === 'writer.effect.send.write_request' &&
			batch.messages.map((m) => m.seqNo)
	).toEqual([7n, 9n])

	// the gate never stalls the drain forever: the final acks complete the close
	let done = drive(
		'ready',
		{
			type: 'writer.stream.write_response',
			acks: [
				{ seqNo: 7n, status: 'written' },
				{ seqNo: 9n, status: 'written' },
			],
		},
		ctx
	)
	expect(done.state).toBe('closed')
})

test('does not locally dedup never-sent manual messages on a close-racing init', () => {
	// Held messages were never sent, so they are in the buffer (not in-flight) and
	// the init dedup must NOT touch them even when their seqNos are <= the server
	// mark — they go out and the SERVER decides the dedup on the wire.
	let ctx = ctxWith()

	drive('idle', { type: 'writer.start' }, ctx)
	drive('connecting', { type: 'writer.write', message: msg(1, 5n) }, ctx)
	drive('connecting', { type: 'writer.close' }, ctx)
	drive('connecting', { type: 'writer.pump' }, ctx)

	// server already has lastSeqNo=100 — greater than the buffered seqNo 5
	let init = drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 100n },
		ctx
	)

	// never-sent messages must not be reported as acknowledged/skipped locally
	expect(init.emitted.filter((o) => o.type === 'writer.acknowledgments')).toHaveLength(0)
	expect(ctx.messages.length - ctx.inflightCount).toBe(1)
	expect(init.state).toBe('ready')

	// and the drain proceeds with the user's number
	let pumped = drive('ready', { type: 'writer.pump' }, ctx)
	expect(pumped.effects.find((e) => e.type === 'writer.effect.send.write_request')).toBeDefined()
})

test('errors the gated close when the first init never arrives', () => {
	// If the init NEVER comes, the gated drain must not close cleanly over undelivered
	// data: graceful_timeout ends in `errored` (writer.error before writer.closed) —
	// the documented close() contract ("timeout with undelivered messages" rejects).
	let ctx = ctxWith()

	drive('idle', { type: 'writer.start' }, ctx)
	drive('connecting', { type: 'writer.write', message: msg(1) }, ctx)
	let closing = drive('connecting', { type: 'writer.close' }, ctx)
	expect(
		closing.effects.some(
			(e) => e.type === 'writer.effect.timer.schedule' && e.which === 'graceful_timeout'
		)
	).toBe(true)

	drive('connecting', { type: 'writer.pump' }, ctx)
	let timedOut = drive('connecting', { type: 'writer.timer.graceful_timeout' }, ctx)

	expect(timedOut.state).toBe('errored')
	let types = timedOut.emitted.map((o) => o.type)
	expect(types.indexOf('writer.error')).toBeGreaterThanOrEqual(0)
	expect(types.indexOf('writer.error')).toBeLessThan(types.indexOf('writer.closed'))
})

test('defers a flush requested during a gated close until the init unlocks the drain', () => {
	// A flush dispatched while closing AND still gated (no init yet) must neither
	// resolve prematurely nor push anything on the wire; it pends on the drain.
	let ctx = ctxWith()

	drive('idle', { type: 'writer.start' }, ctx)
	drive('connecting', { type: 'writer.write', message: msg(1) }, ctx)
	drive('connecting', { type: 'writer.close' }, ctx)

	let flushed = drive('connecting', { type: 'writer.flush', requestId: 1 }, ctx)
	expect(flushed.emitted).toHaveLength(0) // not drained — must not resolve now
	expect([...ctx.flushes.values()]).toEqual([1])

	// the pump requestFlush dispatched is still gated
	let gated = drive('connecting', { type: 'writer.pump' }, ctx)
	expect(gated.effects).toHaveLength(0)

	// init → pump → ack: flush resolves inside the drain
	drive(
		'connecting',
		{ type: 'writer.stream.init_response', sessionId: 's1', lastSeqNo: 0n },
		ctx
	)
	drive('ready', { type: 'writer.pump' }, ctx)
	let acked = drive(
		'ready',
		{ type: 'writer.stream.write_response', acks: [{ seqNo: 1n, status: 'written' }] },
		ctx
	)
	expect(acked.emitted.map((o) => o.type)).toEqual([
		'writer.acknowledgments',
		'writer.flushed',
		'writer.closed',
	])
})

// ── resource / memory ────────────────────────────────────────────────────────────

test('reclaims the message array as acknowledgments accumulate', () => {
	let ctx = ctxWith({ hasEverConnected: true })

	// Write, send and acknowledge many messages one at a time. Garbage compaction
	// must keep the backing array bounded — a leak would grow it without limit.
	for (let i = 0; i < 5000; i++) {
		drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
		drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
		drive(
			'ready',
			{
				type: 'writer.stream.write_response',
				acks: [{ seqNo: ctx.lastSeqNo, status: 'written' }],
			},
			ctx
		)
	}

	expect(ctx.messages.length).toBeLessThan(16)
})

test('releases the message buffer on destroy', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	drive('ready', { type: 'writer.write', message: msg(1) }, ctx)
	drive('ready', { type: 'writer.write', message: msg(2) }, ctx)
	drive('ready', { type: 'writer.timer.flush_tick' }, ctx)

	let d = drive('ready', { type: 'writer.destroy', reason: new Error('x') }, ctx)

	expect(d.state).toBe('closed')
	expect(d.ctx.messages).toHaveLength(0)
	expect(d.ctx.messages.length - d.ctx.inflightCount).toBe(0)
	expect(d.ctx.inflightCount).toBe(0)
})

test('releases the message buffer on a terminal error', () => {
	let ctx = ctxWith({
		hasEverConnected: true,
		messages: [msg(1)],
	})
	let d = drive('reconnecting', { type: 'writer.timer.recovery_window' }, ctx)

	expect(d.state).toBe('errored')
	expect(d.ctx.messages).toHaveLength(0)
})

test('releases recovered payloads after every reconnect without normal acknowledgments', () => {
	let ctx = ctxWith({ hasEverConnected: true })
	for (let i = 1; i <= 10; i++) {
		drive('ready', { type: 'writer.write', message: msg(i) }, ctx)
		drive('ready', { type: 'writer.timer.flush_tick' }, ctx)
		let recovered = drive(
			'connecting',
			{ type: 'writer.stream.init_response', sessionId: `s${i}`, lastSeqNo: BigInt(i) },
			ctx
		)
		expect(recovered.emitted).toContainEqual({
			type: 'writer.acknowledgments',
			acknowledgments: new Map([[BigInt(i), 'skipped']]),
			freedBufferBytes: 1n,
		})
		expect(ctx.messages).toHaveLength(0)
		expect(ctx.messages.length - ctx.inflightCount).toBe(0)
		expect(ctx.inflightCount).toBe(0)
	}
})

test('fills a 48 MiB payload batch without charging metadata or framing', () => {
	let ctx = ctxWith()
	let payload = new Uint8Array(24 * 1024 * 1024)
	for (let i = 0; i < 2; i++) {
		drive(
			'ready',
			{
				type: 'writer.write',
				message: {
					data: payload,
					uncompressedSize: BigInt(payload.length),
					bufferedSize: BigInt(payload.length) + 261n,
					seqNo: 0n,
					createdAt: new Date(0),
					metadataItems: { trace: new Uint8Array(256) },
				},
			},
			ctx
		)
	}
	let result = drive('ready', { type: 'writer.pump' }, ctx)
	expect(result.effects).toHaveLength(1)
	expect(result.effects[0]).toMatchObject({
		type: 'writer.effect.send.write_request',
		messages: { length: 2 },
	})
	expect(ctx.unsentBytes).toBe(0n)
})
