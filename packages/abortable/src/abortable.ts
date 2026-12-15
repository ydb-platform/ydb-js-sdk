import { addAbortListener } from 'node:events'

export function abortable<T>(signal: AbortSignal | undefined, promise: Promise<T>): Promise<T> {
	if (!signal) {
		return promise
	}
	if (signal.aborted) {
		void promise.catch(() => {})
		return Promise.reject(signal.reason)
	}

	let listener: Disposable
	let abortPromise = new Promise<T>((_, reject) => {
		listener = addAbortListener(signal, () => reject(signal.reason))
	})

	return Promise.race([promise, abortPromise]).finally(() => {
		listener[Symbol.dispose]()
	})
}
