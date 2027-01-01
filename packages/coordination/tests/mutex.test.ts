import { afterAll, beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import { CoordinationClient, type CoordinationSession } from '@ydbjs/coordination'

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
	testNodePath = `/local/test-coord-mutex-${suffix}`

	await client.createNode(testNodePath, {}, ctx.signal)
	let opened: CoordinationSession | undefined
	onTestFinished(async () => {
		opened?.destroy()
		await client.dropNode(testNodePath, AbortSignal.timeout(5000))
	})
	opened = await client.createSession(testNodePath, {}, ctx.signal)
	session = opened
})

test('exposes the underlying semaphore name', () => {
	let mutex = session.mutex('my-named-mutex')
	expect(mutex.name).toBe('my-named-mutex')
})

test('auto-creates the ephemeral semaphore on first lock', async (tc) => {
	let mutex = session.mutex(`mutex-${Date.now()}`)

	await using lock = await mutex.lock(tc.signal)

	expect(lock.signal.aborted).toBe(false)
	await lock.release(tc.signal)
})

test('returns null from tryLock while another session holds the lock', async (tc) => {
	let name = `mutex-${Date.now()}`

	// Session A takes the lock first.
	await using lockA = await session.mutex(name).lock(tc.signal)

	// Session B must not be able to grab it while A still holds it.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	await expect(sessionB.mutex(name).tryLock(tc.signal)).resolves.toBeNull()

	await lockA.release(tc.signal)
})

test('succeeds from tryLock once the previous holder releases', async (tc) => {
	let name = `mutex-${Date.now()}`
	let mutex = session.mutex(name)

	// Take and immediately release the lock...
	await using lockA = await mutex.lock(tc.signal)
	await lockA.release(tc.signal)

	// ...then confirm a fresh tryLock succeeds now that it's free.
	await using lockAgain = await mutex.tryLock(tc.signal)

	expect(lockAgain).not.toBeNull()
	await lockAgain!.release(tc.signal)
})

test('blocks a second session from locking until the first releases', async (tc) => {
	let name = `mutex-${Date.now()}`

	await using lockA = await session.mutex(name).lock(tc.signal)

	// Session B's lock() must block while A still holds it.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	let [lockB] = await Promise.all([
		sessionB.mutex(name).lock(tc.signal),
		(async () => {
			await expect
				.poll(async () =>
					(
						await session.semaphore(name).describe({ waiters: true }, tc.signal)
					).waiters?.some((waiter) => waiter.sessionId === sessionB.sessionId)
				)
				.toBe(true)
			await lockA.release(tc.signal)
		})(),
	])
	await lockB.release(tc.signal)
})

test('a cancelled waiter does not keep the mutex after the holder releases it', async ({
	signal,
}) => {
	let name = 'cancelled-waiter'
	await using holder = await session.mutex(name).lock(signal)
	await using waiter = await client.createSession(testNodePath, {}, signal)
	await using observer = await client.createSession(testNodePath, {}, signal)
	let semaphore = observer.semaphore(name)
	let controller = new AbortController()
	let pending = waiter.mutex(name).lock(AbortSignal.any([signal, controller.signal]))
	await expect
		.poll(
			async () =>
				(await semaphore.describe({ waiters: true }, signal)).waiters?.[0]?.sessionId
		)
		.toBe(waiter.sessionId)
	controller.abort(new Error('cancelled'))
	await expect(pending).rejects.toBe(controller.signal.reason)
	await holder.release(signal)

	await expect
		.poll(async () => {
			await using lock = await observer.mutex(name).tryLock(signal)
			return lock !== null
		})
		.toBe(true)
})
