import { randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { expect, inject, test } from 'vitest'

import { CoordinationClient, LeaseReleasedError } from '@ydbjs/coordination'
import { Driver } from '@ydbjs/core'

test('leadership signals the terminal session before another candidate runs', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await driver.ready(signal)
	let client = new CoordinationClient(driver)
	let path = '/local/leadership-signal-' + randomUUID()
	await client.createNode(path, {}, signal)
	try {
		await using first = await client.createSession(path, {}, signal)
		await first.semaphore('leader').create({ limit: 1 }, signal)
		let old = await first.election('leader').campaign(Uint8Array.of(1), signal)
		expect(old.signal.aborted).toBe(false)
		await first.close(signal)
		await using second = await client.createSession(path, {}, signal)
		await using current = await second.election('leader').campaign(Uint8Array.of(2), signal)
		expect(current.signal.aborted).toBe(false)
		expect(old.signal.aborted).toBe(true)
		expect(old.signal.reason).toBe(first.signal.reason)
	} finally {
		await client.dropNode(path, AbortSignal.timeout(5000))
	}
})

test('repeated resignations leave the active session ready for another campaign', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	let client = new CoordinationClient(driver)
	let path = '/local/leadership-resign-' + randomUUID()
	await client.createNode(path, {}, signal)
	try {
		await using session = await client.createSession(path, {}, signal)
		await session.semaphore('leader').create({ limit: 1 }, signal)
		let election = session.election('leader')
		let baseline = getEventListeners(session.signal, 'abort').length
		for (let i = 0; i < 16; i++) {
			// Each campaign must acquire the ownership released by the preceding iteration.
			// oxlint-disable-next-line no-await-in-loop
			let leadership = await election.campaign(Uint8Array.of(i), signal)
			expect(leadership.signal.aborted).toBe(false)
			// oxlint-disable-next-line no-await-in-loop
			await leadership.resign(signal)
			expect(leadership.signal.reason).toBeInstanceOf(LeaseReleasedError)
			expect(getEventListeners(session.signal, 'abort')).toHaveLength(baseline)
		}
		expect(session.signal.aborted).toBe(false)
	} finally {
		await client.dropNode(path, AbortSignal.timeout(5000))
	}
})
