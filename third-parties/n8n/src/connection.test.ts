import { expect, test } from 'vitest'

import { connect, operationSignal, ydbMethods } from './connection.js'

test('credentials reject secrets in URLs and do not echo malformed keys', async ({ signal }) => {
	let samples = [
		{ connectionString: 'grpc://user:secret@localhost/local', auth: 'password' },
		{ connectionString: 'grpc://localhost/local?token=secret', auth: 'token' },
		{
			connectionString: 'grpcs://localhost/local',
			auth: 'serviceAccount',
			serviceAccountKey: 'secret',
		},
	]
	await Promise.all(
		samples.map(async (credential) => {
			let getCredentials = async <T extends object>() => credential as T
			await expect(connect({ getCredentials }, signal)).rejects.toThrow(/^((?!secret).)*$/)
			let result = await ydbMethods.credentialTest.testYdbConnection({
				id: 'test',
				name: 'test',
				type: 'ydbApi',
				data: credential,
			})
			expect(result.status).toBe('Error')
			expect(result.message).not.toContain('secret')
		})
	)
})

test('propagates execution cancellation before opening a driver', async () => {
	let controller = new AbortController()
	let signal = operationSignal({ getExecutionCancelSignal: () => controller.signal })
	let reason = new Error('Workflow stopped')
	controller.abort(reason)
	await expect(
		connect(
			{
				getCredentials: async () => {
					throw new Error('No credentials expected')
				},
			},
			signal
		)
	).rejects.toBe(reason)
})
