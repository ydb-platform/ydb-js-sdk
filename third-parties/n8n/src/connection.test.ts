import { expect, test, vi } from 'vitest'

import { connect, driverSettings, operationSignal, ydbMethods } from './connection.js'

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

test('metadata uses only the worker database and needs no stored secret', async () => {
	let endpoint = 'grpcs://db.example.org:2135/production'
	vi.stubEnv('N8N_YDB_METADATA_CONNECTION_STRING', endpoint)
	// Exercise the SDK provider without accessing an instance metadata service.
	using fetch = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async () =>
			Response.json({ access_token: 'test-instance', expires_in: 3600 })
		)
	try {
		let configuration = driverSettings({ auth: 'metadata' })
		expect(configuration.connectionString).toBe(endpoint)
		expect(configuration.options.secureOptions).toBeUndefined()
		expect(fetch).not.toHaveBeenCalled()
		expect(await configuration.options.credentialsProvider.getToken()).toBe('test-instance')
		expect(fetch).toHaveBeenCalledOnce()
		let stale = driverSettings({
			auth: 'metadata',
			connectionString: 'grpc://other.example.org/test',
			ca: 'old CA',
			token: 'old',
		})
		expect(stale.connectionString).toBe(endpoint)
		expect(stale.options.secureOptions).toBeUndefined()
	} finally {
		vi.unstubAllEnvs()
	}
})

test('metadata requires a trusted TLS connection configured on the worker', () => {
	try {
		vi.stubEnv('N8N_YDB_METADATA_CONNECTION_STRING', undefined)
		expect(() => driverSettings({ auth: 'metadata' })).toThrow(
			'N8N_YDB_METADATA_CONNECTION_STRING'
		)
		vi.stubEnv('N8N_YDB_METADATA_CONNECTION_STRING', 'grpc://localhost:2136/local')
		expect(() => driverSettings({ auth: 'metadata' })).toThrow('grpcs://')
		expect(
			driverSettings({ auth: 'anonymous', connectionString: 'grpc://localhost:2136/local' })
				.connectionString
		).toBe('grpc://localhost:2136/local')
	} finally {
		vi.unstubAllEnvs()
	}
})
