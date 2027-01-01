import { abortable } from '@ydbjs/abortable'

import type { VectorTables } from './vector-table.js'

type Reader = Awaited<ReturnType<VectorTables['open']>>
type Pending = {
	controller: AbortController
	promise: Promise<Reader>
	waiters: number
}

let maxReaders = 128

export class VectorReaders {
	#tables: VectorTables
	#ready = new Map<string, Reader>()
	#pending = new Map<string, Pending>()

	constructor(tables: VectorTables) {
		this.#tables = tables
	}

	get(name: string, signal?: AbortSignal) {
		let reader = this.#ready.get(name)
		if (!reader) return this.refresh(name, signal)

		this.#ready.delete(name)
		this.#ready.set(name, reader)
		return reader
	}

	async refresh(name: string, signal?: AbortSignal) {
		let pending = this.#pending.get(name)
		if (!pending) {
			this.#ready.delete(name)
			let controller = new AbortController()
			let promise = this.#open(name, controller.signal)
			pending = { controller, promise, waiters: 0 }
			this.#pending.set(name, pending)
		}

		pending.waiters++
		try {
			return await abortable(signal, pending.promise)
		} finally {
			// A caller owns its wait. Only the last one may cancel the shared RPC.
			if (--pending.waiters === 0 && this.#pending.get(name) === pending) {
				this.#pending.delete(name)
				pending.controller.abort()
			}
		}
	}

	async #open(name: string, signal: AbortSignal) {
		try {
			let reader = await this.#tables.open(name, signal)
			if (signal.aborted) {
				reader[Symbol.dispose]()
				throw signal.reason
			}

			// Eviction releases only the cache reference. A caller may still be about to
			// use this collection, which borrows the client and holds no session.
			if (this.#ready.size >= maxReaders) {
				this.#ready.delete(this.#ready.keys().next().value!)
			}

			this.#ready.set(name, reader)
			return reader
		} finally {
			if (!signal.aborted) this.#pending.delete(name)
		}
	}

	invalidate(name: string) {
		let pending = this.#pending.get(name)
		this.#pending.delete(name)
		pending?.controller.abort(new Error('Vector index changed during schema lookup'))

		let reader = this.#ready.get(name)
		this.#ready.delete(name)
		if (reader) void reader.rows[Symbol.asyncDispose]()
	}

	clear() {
		for (let reader of this.#ready.values()) reader[Symbol.dispose]()
		this.#ready.clear()
	}
}
