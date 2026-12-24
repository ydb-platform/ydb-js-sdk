import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { CoordinationClient } from '@ydbjs/coordination'
import { Driver } from '@ydbjs/core'

using driver = new Driver(process.env.YDB_CONNECTION_STRING ?? 'grpc://localhost:2136/local')
let client = new CoordinationClient(driver)
let nodePath = `${driver.database.replace(/\/$/, '')}/resource-management-example-${randomUUID()}`
let signal = AbortSignal.timeout(10_000)

await driver.ready(signal)
await client.createNode(nodePath, {}, signal)
try {
	{
		await using session = await client.createSession(nodePath, {}, signal)
		await session.semaphore('quota').create({ limit: 10 }, signal)
		await session.semaphore('leader').create({ limit: 1 }, signal)
	}

	let failure = new Error('simulated job failure')
	try {
		await using session = await client.createSession(nodePath, {}, signal)
		await using lock = await session.mutex('job').lock(signal)
		lock.signal.throwIfAborted()
		throw failure
	} catch (error) {
		if (error !== failure) throw error
		console.log('Released the lock and session after a job failure')
	}

	{
		await using session = await client.createSession(nodePath, {}, signal)
		await using lock = await session.mutex('job').lock(signal)
		await using lease = await session.semaphore('quota').acquire({ count: 1 }, signal)
		await sleep(200, undefined, {
			signal: AbortSignal.any([signal, session.signal, lock.signal, lease.signal]),
		})
		console.log('Completed work under the lock and quota lease')
	}

	{
		await using session = await client.createSession(nodePath, {}, signal)
		await using leadership = await session
			.election('leader')
			.campaign(new TextEncoder().encode('worker-a'), signal)
		await sleep(200, undefined, { signal: AbortSignal.any([signal, leadership.signal]) })
		console.log('Completed leader work')
	}
} finally {
	await client.dropNode(nodePath, AbortSignal.timeout(5_000))
}
