import diagnostics_channel from 'node:diagnostics_channel'
import { inspect } from 'node:util'

// Subscribe to the topic writer/reader diagnostics_channel events and print each to
// stderr as structured lifecycle lines. This complements verbose `DEBUG='ydbjs:*'`
// output: the DC events are machine-parseable (session / reconnect / error payloads),
// so a run can be asserted on them. diagnostics_channel is thread-local, so the
// subscriber must run in the same worker thread as the writer/reader — attach it
// out-of-band via `--import ./instrument.js`.
//
//   using _dc = subscribeTopicDiagnostics()
function subscribe(channels: Record<string, (message: any) => string>): Disposable {
	using subscriptions = new DisposableStack()

	for (let [name, format] of Object.entries(channels)) {
		let handler = (message: unknown) => {
			console.error('[dc] %s | %s', name, format(message))
		}

		diagnostics_channel.subscribe(name, handler)
		subscriptions.defer(() => diagnostics_channel.unsubscribe(name, handler))
	}

	return subscriptions.move()
}

export function subscribeWriterDiagnostics(): Disposable {
	return subscribe({
		'ydb:topic.writer.session.started': (m) =>
			`${m.producer} session=${m.sessionId} lastSeqNo=${m.lastSeqNo}`,
		'ydb:topic.writer.reconnecting': (m) =>
			`${m.producer} attempt=${m.attempt} error=${inspect(m.error, { depth: 6 })}`,
		'ydb:topic.writer.errored': (m) =>
			`${m.producer} TERMINAL error=${inspect(m.error, { depth: 6 })}`,
		'ydb:topic.writer.closed': (m) => `${m.producer} closed`,
	})
}

export function subscribeReaderDiagnostics(): Disposable {
	return subscribe({
		'ydb:topic.reader.partition.started': (m) =>
			`${m.consumer} p=${m.partitionId} session=${m.partitionSessionId} committed=${m.committedOffset}`,
		'ydb:topic.reader.partition.stopped': (m) => `${m.consumer} p=${m.partitionId} ${m.reason}`,
		'ydb:topic.reader.reconnecting': (m) =>
			`${m.consumer} attempt=${m.attempt} error=${inspect(m.error, { depth: 6 })}`,
		'ydb:topic.reader.errored': (m) =>
			`${m.consumer} TERMINAL error=${inspect(m.error, { depth: 6 })}`,
		'ydb:topic.reader.closed': (m) => `${m.consumer} closed`,
	})
}

export function subscribeTopicDiagnostics(): Disposable {
	using subscriptions = new DisposableStack()
	subscriptions.use(subscribeWriterDiagnostics())
	subscriptions.use(subscribeReaderDiagnostics())

	return subscriptions.move()
}
