import type { Driver } from '@ydbjs/core'

import { DURATION_ELAPSED, isAbortedBySignal } from './worker-api.ts'

export function kvTableName(namespace: string | undefined): string {
	if (!namespace || !/^[a-zA-Z0-9_]{1,64}$/.test(namespace))
		throw new Error('Invalid KV namespace')
	return `test_${namespace}`
}

export function reportKvIncomplete(worker: string, reason: unknown): void {
	if (process.exitCode) return
	console.error('[%s] verification incomplete:', worker, reason)
	process.exitCode = 1
}

export async function waitForKvDriver(
	driver: Driver,
	signal: AbortSignal,
	worker: string
): Promise<boolean> {
	try {
		await driver.ready(signal)
		return true
	} catch (error) {
		if (!isAbortedBySignal(error, signal)) throw error
		if (signal.reason === DURATION_ELAPSED)
			reportKvIncomplete(worker, 'driver was not ready before the measurement window ended')
		return false
	}
}
