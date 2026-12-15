import assert from 'node:assert/strict'

export function kvTableName(namespace: string | undefined): string {
	assert(namespace && /^[a-zA-Z0-9_]{1,64}$/.test(namespace), 'Invalid KV namespace')

	return `test_${namespace}`
}
