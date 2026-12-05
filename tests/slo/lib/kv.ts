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
