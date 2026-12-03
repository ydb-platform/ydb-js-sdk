import { randomUUID } from 'node:crypto'
import { CoordinationClient } from '@ydbjs/coordination'
import { Driver } from '@ydbjs/core'

let connectionString = process.env.YDB_CONNECTION_STRING ?? 'grpc://localhost:2136/local'
using driver = new Driver(connectionString)
await driver.ready(AbortSignal.timeout(10_000))
let client = new CoordinationClient(driver)

let utf8 = new TextEncoder()
let text = new TextDecoder()

let nodePath = `${driver.database}/service-discovery-example-${randomUUID()}`
let semaphoreName = 'endpoints'

// ── worker registration ───────────────────────────────────────────────────────

// Each worker acquires one ephemeral token and attaches its endpoint as data.
// The server creates the semaphore automatically (limit = MAX_UINT64 for ephemeral).
// When the session dies — gracefully or by expiry — the token is released and
// the worker disappears from the endpoint list automatically.
async function runWorker(endpoint, signal, { onRegistered, stop = signal } = {}) {
	console.log(`[worker] ${endpoint} starting`)

	for await (let session of client.openSession(nodePath, { recoveryWindow: 15_000 }, signal)) {
		let semaphore = session.semaphore(semaphoreName)

		try {
			// ephemeral: true — no createSemaphore needed, server handles it.
			await using lease = await semaphore.acquire({
				count: 1,
				data: utf8.encode(endpoint),
				ephemeral: true,
			})

			console.log(`[worker] ${endpoint} registered`)
			onRegistered?.()

			// Hold registration until the session dies or external signal fires.
			await waitForAbort(AbortSignal.any([lease.signal, session.signal, stop]))

			// await using → lease.release() called here.
			// The endpoint disappears from the owners list immediately.
		} catch (e) {
			if (signal.aborted) break
			if (session.signal.aborted) {
				console.log(`[worker] ${endpoint} session expired, re-registering`)
				continue
			}
			throw e
		}

		break
	}

	console.log(`[worker] ${endpoint} unregistered`)
}

// ── endpoint watcher ──────────────────────────────────────────────────────────

// watch() yields immediately with the current owner list, then on every change.
// When the session restarts after expiry, the latest state is delivered again —
// no stale data, no missed updates.
async function watchEndpoints(signal) {
	console.log('[watcher] starting')
	let sawSecondWorker = false

	for await (let session of client.openSession(nodePath, { recoveryWindow: 15_000 }, signal)) {
		let semaphore = session.semaphore(semaphoreName)

		try {
			for await (let description of semaphore.watch({ owners: true }, signal)) {
				let endpoints = (description.owners ?? []).map((o) => text.decode(o.data))

				console.log('[watcher] available workers:', endpoints.length ? endpoints : '(none)')
				if (endpoints.includes('worker-b:8081')) sawSecondWorker = true
				else if (sawSecondWorker) return
			}
		} catch (e) {
			if (signal.aborted) break
			if (session.signal.aborted) {
				console.log('[watcher] session expired, reconnecting')
				continue
			}
			throw e
		}

		break
	}

	console.log('[watcher] done')
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
	let ctrl = new AbortController()
	let signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(5_000)])
	await client.createNode(nodePath, {}, signal)
	try {
		// The watcher needs a registered owner before it can describe the ephemeral semaphore.
		let onRegistered
		let registered = new Promise((resolve) => {
			onRegistered = resolve
		})
		let firstWorker = runWorker('worker-a:8080', signal, {
			onRegistered,
		})
		await Promise.race([registered, firstWorker])
		signal.throwIfAborted()
		await Promise.all([
			firstWorker,
			runWorker('worker-b:8081', signal, { stop: AbortSignal.timeout(2_000) }),
			runWorker('worker-c:8082', signal),
			(async () => {
				await watchEndpoints(signal)
				signal.throwIfAborted()
				ctrl.abort()
			})(),
		])
	} finally {
		ctrl.abort()
		await client.dropNode(nodePath, AbortSignal.timeout(5000))
	}
}

function waitForAbort(signal) {
	if (signal.aborted) {
		return Promise.resolve()
	}

	return new Promise((resolve) => {
		signal.addEventListener('abort', resolve, { once: true })
	})
}

await main()
