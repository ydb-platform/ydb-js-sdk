import { expect, test, vi } from 'vitest'

import { connect, driverSettings, linkOperation, ydbMethods } from './connection.js'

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
	using operation = linkOperation({ getExecutionCancelSignal: () => controller.signal })
	let reason = new Error('Workflow stopped')

	controller.abort(reason)

	await expect(
		connect(
			{
				getCredentials: async () => {
					throw new Error('No credentials expected')
				},
			},
			operation.signal
		)
	).rejects.toBe(reason)
})

test('metadata uses the SDK default unless this credential supplies a token endpoint', async () => {
	// No instance metadata service is available in CI.
	using fetch = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async () =>
			Response.json({ access_token: 'instance', expires_in: 3600 })
		)

	let primary = driverSettings({
		auth: 'metadata',
		connectionString: 'grpcs://db.example.org/one',
		metadataEndpoint: '',
	})

	let endpoint = 'http://localhost:8080/token'
	let other = driverSettings({
		auth: 'metadata',
		connectionString: 'grpcs://other.example.org/two',
		ca: 'test CA',
		metadataEndpoint: endpoint,
	})

	expect(primary.connectionString).toBe('grpcs://db.example.org/one')
	expect(other.connectionString).toBe('grpcs://other.example.org/two')
	expect(other.options.secureOptions).toEqual({ ca: 'test CA' })
	expect(fetch).not.toHaveBeenCalled()

	expect(await primary.options.credentialsProvider.getToken()).toBe('instance')
	expect(await other.options.credentialsProvider.getToken()).toBe('instance')
	expect(fetch.mock.calls.map(([url]) => url)).toEqual([
		'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
		endpoint,
	])
})

test('metadata requires the database connection string and rejects an invalid token endpoint', () => {
	expect(() => driverSettings({ auth: 'metadata' })).toThrow('connection string')

	expect(() =>
		driverSettings({
			auth: 'metadata',
			connectionString: 'grpcs://db.example.org/one',
			metadataEndpoint: 'invalid',
		})
	).toThrow('Metadata Endpoint')
})
