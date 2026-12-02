import { addAbortListener } from 'node:events'

export interface LinkedSignal extends Disposable {
	signal: AbortSignal
}

export function linkSignals(...signals: (AbortSignal | undefined)[]): LinkedSignal {
	let ac = new AbortController()
	let listeners: Disposable[] = []

	function finish(reason?: unknown) {
		if (ac.signal.aborted) return
		for (let listener of listeners) listener[Symbol.dispose]()
		listeners.length = 0
		ac.abort(reason)
	}

	for (let [i, signal] of signals.entries()) {
		if (!signal || signals.indexOf(signal) !== i) continue
		if (signal.aborted) {
			finish(signal.reason)
			break
		}
		listeners.push(addAbortListener(signal, () => finish(signal.reason)))
	}

	return { signal: ac.signal, [Symbol.dispose]: () => finish() }
}
