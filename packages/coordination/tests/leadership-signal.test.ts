import { randomUUID } from 'node:crypto'
import { expect, inject, test } from 'vitest'

import { CoordinationClient } from '@ydbjs/coordination'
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
