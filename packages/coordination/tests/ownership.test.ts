import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, expect, inject, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import {
	CoordinationClient,
	type CoordinationSession,
	LeaderChangedError,
	ObservationEndedError,
} from '@ydbjs/coordination'
import { YDBError } from '@ydbjs/error'

let driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
afterAll(() => driver.close())
let client = new CoordinationClient(driver)
let session: CoordinationSession

beforeEach(async ({ signal, onTestFinished }) => {
	let path = '/local/check-' + randomUUID()
	await client.createNode(path, {}, signal)
	let current: CoordinationSession | undefined
	onTestFinished(async () => {
		current?.destroy()
		await client.dropNode(path, AbortSignal.timeout(5000))
	})
	current = await client.createSession(path, {}, signal)
	session = current
})

test('tryAcquire reports a missing semaphore as an error', async ({ signal }) => {
	await expect(session.semaphore('missing').tryAcquire({}, signal)).rejects.toBeInstanceOf(
		YDBError
	)
})

test('disposing a released lease leaves a new acquisition on the same session intact', async ({
	signal,
}) => {
	let sem = session.semaphore('jobs')
	await sem.create({ limit: 1 }, signal)
	let previous = await sem.acquire({}, signal)
	await previous.release(signal)
	await using current = await sem.acquire({}, signal)
	await previous[Symbol.asyncDispose]()
	expect(current.signal.aborted).toBe(false)
	expect((await sem.describe({}, signal)).count).toBe(1n)
})

test('a single lease can cover multiple tokens', async ({ signal }) => {
	let sem = session.semaphore('jobs')
	await sem.create({ limit: 3 }, signal)
	await using lease = await sem.acquire({ count: 2 }, signal)
	expect(lease.signal.aborted).toBe(false)
	expect((await sem.describe({}, signal)).count).toBe(2n)
})

test('a new term on the same session invalidates the previous leader state', async ({ signal }) => {
	await session.semaphore('leader').create({ limit: 1 }, signal)
	let election = session.election('leader')
	await using previous = await election.campaign(Uint8Array.of(1), signal)
	let watch = election.observe(signal)[Symbol.asyncIterator]()
	try {
		let first = await watch.next()
		await previous.resign(signal)
		await using current = await election.campaign(Uint8Array.of(2), signal)
		let second = await watch.next()
		expect(current.signal.aborted).toBe(false)
		expect(first.value.signal.reason).toBeInstanceOf(LeaderChangedError)
		expect(second.value.data[0]).toBe(2)
	} finally {
		await watch.return?.()
	}
})

test('stopping observation aborts the last state', async ({ signal }) => {
	await session.semaphore('leader').create({ limit: 1 }, signal)
	let election = session.election('leader')
	await using leader = await election.campaign(Uint8Array.of(1), signal)
	let watch = election.observe(signal)[Symbol.asyncIterator]()
	let state = await watch.next()
	await watch.return?.()
	expect(state.value.signal.reason).toBeInstanceOf(ObservationEndedError)
	expect(leader.signal.aborted).toBe(false)
})
