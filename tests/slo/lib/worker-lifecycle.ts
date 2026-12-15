import { addAbortListener } from 'node:events'
import { Worker } from 'node:worker_threads'

import type { ControlMessage, WorkerData } from './worker-api.ts'

export class WorkerGroup implements AsyncDisposable {
	#running = new Set<Worker>()
	#results: Map<string, unknown> | undefined

	constructor(results?: Map<string, unknown>) {
		this.#results = results
	}

	start(entry: string, data: WorkerData): Worker {
		let worker = new Worker(new URL(`./${entry}.js`, import.meta.url), { workerData: data })

		let results = this.#results
		if (results) {
			results.delete(entry)
			worker.once('message', (result) => results.set(entry, result))
		}

		this.#running.add(worker)
		worker.once('exit', () => this.#running.delete(worker))

		return worker
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await Promise.all(
			Array.from(this.#running, (worker) => {
				// Partial startup can leave a sibling without its normal error listener.
				let exited = waitForWorkerExit(worker).catch(() => {})

				return Promise.all([worker.terminate(), exited])
			})
		)
	}
}

export function waitForWorkerExit(worker: {
	once(event: 'error', listener: (error: Error) => void): unknown
	once(event: 'exit', listener: (code: number) => void): unknown
	off(event: 'error', listener: (error: Error) => void): unknown
}): Promise<number> {
	return new Promise((resolve, reject) => {
		let failure: Error | undefined

		let onError = (error: Error) => {
			failure = error
		}

		worker.once('error', onError)
		worker.once('exit', (code) => {
			worker.off('error', onError)

			if (failure) {
				reject(failure)
			} else {
				resolve(code)
			}
		})
	})
}

export async function runWorker(
	group: WorkerGroup,
	name: string,
	data: WorkerData,
	options: { signal?: AbortSignal; stopGraceMs?: number; timeoutMs?: number } = {}
): Promise<number> {
	let worker = group.start(name, data)
	let timedOut = false

	let terminate = (ms: number) => {
		timedOut = true
		console.error('[index] %s did not exit within %dms, terminating', name, ms)
		void worker.terminate().catch((error: unknown) => console.error('[index]', name, error))
	}

	using resources = new DisposableStack()
	let deadline =
		options.timeoutMs === undefined
			? undefined
			: resources.use(setTimeout(terminate, options.timeoutMs, options.timeoutMs))

	let stop = () => {
		let grace = options.stopGraceMs ?? 5000
		worker.postMessage({ type: 'stop' } satisfies ControlMessage)

		clearTimeout(deadline)
		resources.use(setTimeout(terminate, grace, grace).unref())
	}

	if (options.signal?.aborted) {
		stop()
	} else if (options.signal) {
		resources.use(addAbortListener(options.signal, stop))
	}

	let code = await waitForWorkerExit(worker)

	return timedOut ? 1 : code
}
