import { afterAll, beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import {
	CoordinationClient,
	type CoordinationSession,
	LeaseReleasedError,
	SessionClosedError,
} from '@ydbjs/coordination'

declare module 'vitest' {
	export interface ProvidedContext {
		connectionString: string
	}
}

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})

afterAll(() => driver.close())
await driver.ready()

let client = new CoordinationClient(driver)

let testNodePath: string
let session: CoordinationSession

beforeEach(async (ctx) => {
	let suffix = `${Date.now()}-${Math.floor(Math.random() * 0xffff).toString(16)}`
	testNodePath = `/local/test-coord-session-${suffix}`

	await client.createNode(testNodePath, {}, ctx.signal)
	let opened: CoordinationSession | undefined
	onTestFinished(async () => {
		opened?.destroy()
		await client.dropNode(testNodePath, AbortSignal.timeout(5000))
	})
	opened = await client.createSession(testNodePath, {}, ctx.signal)
	session = opened
})

// ── Session lifecycle ────────────────────────────────────────────────────────

test('cancelling an idle watch releases its pending read without changing the semaphore', async (tc) => {
	let semaphore = session.semaphore('watch-cancel')
	await semaphore.create({ limit: 1 }, tc.signal)
	let caller = new AbortController()
	let reason = new Error('stop observing')
	let updates = semaphore.watch({ data: true }, AbortSignal.any([tc.signal, caller.signal]))
	let watch = updates[Symbol.asyncIterator]()
	expect((await watch.next()).done).toBe(false)
	let pending = watch.next().catch((error: unknown) => error)
	caller.abort(reason)
	expect(
		await Promise.race([pending, new Promise<void>((resolve) => setImmediate(resolve))])
	).toBe(reason)
	await expect(watch.return?.()).resolves.toMatchObject({ done: true })
	expect(session.status).toBe('ready')
})

test('an already cancelled watch keeps the active subscription', async (tc) => {
	let semaphore = session.semaphore('watch-replace')
	await semaphore.create({ limit: 1 }, tc.signal)
	let original = semaphore.watch({ data: true }, tc.signal)[Symbol.asyncIterator]()
	await original.next()
	let change = original.next()
	let cancelled = new Error('already cancelled')
	let invalid = semaphore.watch({ data: true }, AbortSignal.abort(cancelled))
	await expect(invalid[Symbol.asyncIterator]().next()).rejects.toBe(cancelled)
	await semaphore.update(Uint8Array.of(42), tc.signal)
	let changed = await change
	expect(changed.done).toBe(false)
	expect(Array.from(changed.value!.data)).toEqual([42])
	await original.return?.()
})

test('a pre-cancelled release leaves the lease available for disposal', async (tc) => {
	let semaphore = session.semaphore('release')
	await semaphore.create({ limit: 1 }, tc.signal)
	await using held = await semaphore.acquire({}, tc.signal)
	let reason = new Error('no time to release')
	await expect(held.release(AbortSignal.abort(reason))).rejects.toBe(reason)
	await held[Symbol.asyncDispose]()
	let description = await semaphore.describe({ owners: true }, tc.signal)
	expect(description.owners).toHaveLength(0)
})

test('a pre-cancelled resignation leaves leadership available for disposal', async (tc) => {
	let semaphore = session.semaphore('resign')
	await semaphore.create({ limit: 1 }, tc.signal)
	await using leadership = await session.election('resign').campaign(Uint8Array.of(1), tc.signal)
	let reason = new Error('no time to resign')
	await expect(leadership.resign(AbortSignal.abort(reason))).rejects.toBe(reason)
	await leadership[Symbol.asyncDispose]()
	let description = await semaphore.describe({ owners: true }, tc.signal)
	expect(description.owners).toHaveLength(0)
})

test('session is ready after createSession', () => {
	expect(session.status).toBe('ready')
	expect(session.sessionId).not.toBeNull()
	expect(session.signal.aborted).toBe(false)
})

test('close transitions to closed and aborts signal', async (tc) => {
	await session.close(tc.signal)

	expect(session.status).toBe('closed')
	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBeInstanceOf(SessionClosedError)
})

test('destroy transitions to closed and aborts signal with reason', () => {
	let reason = new Error('test destroy')
	session.destroy(reason)

	expect(session.status).toBe('closed')
	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBe(reason)
})

test('session.signal stays alive while session is ready', () => {
	expect(session.signal.aborted).toBe(false)
})

// ── Lease signal ─────────────────────────────────────────────────────────────

test('lease.signal aborts with LeaseReleasedError after release', async (tc) => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, tc.signal)
	let lease = await sem.acquire({ count: 1 }, tc.signal)

	expect(lease.signal.aborted).toBe(false)

	await lease.release(tc.signal)

	expect(lease.signal.aborted).toBe(true)
	expect(lease.signal.reason).toBeInstanceOf(LeaseReleasedError)
})

test('lease.signal is independent from session.signal', async (tc) => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, tc.signal)
	let lease = await sem.acquire({ count: 1 }, tc.signal)

	session.destroy()

	// Session is dead, but lease.signal is its own AC — not linked
	expect(session.signal.aborted).toBe(true)
	expect(lease.signal.aborted).toBe(false)
})

test('double release is idempotent', async (tc) => {
	let sem = session.semaphore(`sem-${Date.now()}`)

	await sem.create({ limit: 1 }, tc.signal)
	let lease = await sem.acquire({ count: 1 }, tc.signal)

	await lease.release(tc.signal)
	// Second release should not throw
	await expect(lease.release(tc.signal)).resolves.toBeUndefined()
})

// ── User signal cancellation ─────────────────────────────────────────────────

test('user signal cancels pending acquire without killing session', async (tc) => {
	let name = `sem-${Date.now()}`

	let semA = session.semaphore(name)
	await semA.create({ limit: 1 }, tc.signal)

	// Session A fills the semaphore
	let lease = await semA.acquire({ count: 1 }, tc.signal)

	// Session B tries to acquire — will block because A holds the only token
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	let semB = sessionB.semaphore(name)

	let userAC = new AbortController()
	let reason = new Error('user cancelled')
	let acquirePromise = semB.acquire(
		{ count: 1, waitTimeout: 30000 },
		AbortSignal.any([tc.signal, userAC.signal])
	)
	await Promise.all([
		expect(acquirePromise).rejects.toBe(reason),
		(async () => {
			await expect
				.poll(async () =>
					(await semA.describe({ waiters: true }, tc.signal)).waiters?.some(
						(waiter) => waiter.sessionId === sessionB.sessionId
					)
				)
				.toBe(true)
			userAC.abort(reason)
		})(),
	])

	// Both sessions still alive
	expect(session.status).toBe('ready')
	expect(sessionB.status).toBe('ready')

	await lease.release(tc.signal)
})

test('openSession finishes when the caller cancels between iterations', async ({ signal }) => {
	let controller = new AbortController()
	let sessions = client.openSession(
		testNodePath,
		{},
		AbortSignal.any([signal, controller.signal])
	)
	let iterator = sessions[Symbol.asyncIterator]()
	let first = await iterator.next()
	expect(first.done).toBe(false)

	controller.abort()
	await expect(iterator.next()).resolves.toMatchObject({ done: true })
})

async function queuedClaim(
	other: CoordinationSession,
	signal: AbortSignal,
	name = 'shared-waiter'
) {
	let semaphore = session.semaphore(name)
	await semaphore.create({ limit: 1 }, signal)
	let held = await semaphore.acquire({}, signal)
	let controller = new AbortController()
	let pending = other.semaphore(name).acquire({}, AbortSignal.any([signal, controller.signal]))
	await expect
		.poll(
			async () =>
				(await semaphore.describe({ waiters: true }, signal)).waiters?.[0]?.sessionId
		)
		.toBe(other.sessionId)

	return {
		name,
		async cancel() {
			controller.abort()
			await expect(pending).rejects.toBe(controller.signal.reason)
			await expect
				.poll(async () => (await semaphore.describe({ waiters: true }, signal)).waiters)
				.toEqual([])
			expect(held.signal.aborted).toBe(false)
		},
		[Symbol.asyncDispose]() {
			return held.release()
		},
	}
}

test('rejecting a second claim does not orphan the original waiter', async ({ signal }) => {
	await using other = await client.createSession(testNodePath, {}, signal)
	await using claim = await queuedClaim(other, signal)
	await expect(other.semaphore(claim.name).acquire({ count: 2 }, signal)).rejects.toThrow(
		/BAD_REQUEST/
	)
	await claim.cancel()
})

test('cancelling an explicit release cannot strand a cancelled waiter', async ({ signal }) => {
	await using other = await client.createSession(testNodePath, {}, signal)
	await using claim = await queuedClaim(other, signal)
	let controller = new AbortController()
	let released = other.semaphore(claim.name).release(controller.signal)
	let cancelled = claim.cancel()
	controller.abort()
	await Promise.all([cancelled, expect(released).rejects.toBe(controller.signal.reason)])
})

test('a queued claim on a recreated semaphore supersedes earlier ownership', async ({ signal }) => {
	await using other = await client.createSession(testNodePath, {}, signal)
	let original = other.semaphore('recreated')
	await original.create({ limit: 1 }, signal)
	await original.acquire({}, signal)
	await session.semaphore(original.name).delete({ force: true }, signal)
	await using claim = await queuedClaim(other, signal, original.name)
	await claim.cancel()
	let { owners } = await session.semaphore(original.name).describe({ owners: true }, signal)
	expect(owners?.map((owner) => owner.sessionId)).toEqual([session.sessionId])
})
