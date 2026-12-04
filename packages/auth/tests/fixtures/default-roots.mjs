import assert from 'node:assert/strict'
import { StaticCredentialsProvider } from '@ydbjs/auth/static'

let provider = new StaticCredentialsProvider(
	{ username: 'test-user', password: 'test-password' },
	process.argv[2]
)
assert.equal(await provider.getToken(true, AbortSignal.timeout(3000)), 'endpoint-token')
