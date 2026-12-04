import { create } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { abortable, withResolvers } from '@ydbjs/abortable'
import { AuthServiceDefinition, LoginResponseSchema, LoginResultSchema } from '@ydbjs/api/auth'
import { DiscoveryServiceDefinition, WhoAmIResponseSchema } from '@ydbjs/api/discovery'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { StaticCredentialsProvider } from '@ydbjs/auth/static'
import { Metadata, createServer } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { Driver } from './driver.ts'

test.for(['initiator', 'joiner'] as const)(
	'keeps a shared login alive after cancelling its %s',
	async (cancelledCaller, tc) => {
		let loginStarted = withResolvers<AbortSignal>()
		let allowLogin = withResolvers<void>()
		let logins = 0
		let callers: string[] = []
		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())
		server.add(
			{ login: AuthServiceDefinition.login },
			{
				async login(_request, context) {
					logins++
					loginStarted.resolve(context.signal)
					await abortable(context.signal, allowLogin.promise)
					return create(LoginResponseSchema, {
						operation: {
							ready: true,
							status: StatusIds_StatusCode.SUCCESS,
							result: anyPack(
								LoginResultSchema,
								create(LoginResultSchema, { token: 'shared-token' })
							),
						},
					})
				},
			}
		)
		server.add(
			{ whoAmI: DiscoveryServiceDefinition.whoAmI },
			{
				async whoAmI(_request, context) {
					expect(context.metadata.get('x-ydb-auth-ticket')).toBe('shared-token')
					callers.push(String(context.metadata.get('x-caller')))
					return create(WhoAmIResponseSchema)
				},
			}
		)
		let port = await server.listen('127.0.0.1:0')
		let endpoint = `grpc://127.0.0.1:${port}`
		let provider = new StaticCredentialsProvider(
			{ username: 'test', password: 'test' },
			endpoint
		)
		using getToken = vi.spyOn(provider, 'getToken')
		let options = { 'ydb.sdk.enable_discovery': false, credentialsProvider: provider }
		using firstDriver = new Driver(`${endpoint}/local`, options)
		using secondDriver = new Driver(`${endpoint}/local`, options)
		let controller = new AbortController()
		let callerSignal = AbortSignal.any([tc.signal, controller.signal])
		let firstClient = firstDriver.createClient(DiscoveryServiceDefinition)
		let secondClient = secondDriver.createClient(DiscoveryServiceDefinition)
		let call = (client: typeof firstClient, caller: string, signal: AbortSignal) =>
			client.whoAmI({}, { signal, metadata: Metadata({ 'x-caller': caller }) }).then(
				() => undefined,
				(error: unknown) => error
			)
		try {
			let first = call(
				firstClient,
				'initiator',
				cancelledCaller === 'initiator' ? callerSignal : tc.signal
			)
			let loginSignal = await abortable(tc.signal, loginStarted.promise)
			let second = call(
				secondClient,
				'joiner',
				cancelledCaller === 'joiner' ? callerSignal : tc.signal
			)

			await expect.poll(() => getToken.mock.calls.length).toBe(2)
			let interrupted = cancelledCaller === 'initiator' ? first : second
			let survivor = cancelledCaller === 'initiator' ? second : first
			let survivorName = cancelledCaller === 'initiator' ? 'joiner' : 'initiator'
			let reason = new Error('caller cancelled authentication')
			controller.abort(reason)
			await expect(interrupted).resolves.toBe(reason)
			expect(loginSignal.aborted).toBe(false)
			expect(callers).toEqual([])

			allowLogin.resolve()
			await expect(survivor).resolves.toBeUndefined()
			await expect(call(secondClient, 'cached', tc.signal)).resolves.toBeUndefined()
			expect(callers).toEqual([survivorName, 'cached'])
			expect(logins).toBe(1)
		} finally {
			allowLogin.resolve()
		}
	}
)
