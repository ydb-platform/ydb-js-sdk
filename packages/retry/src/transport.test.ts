import { DiscoveryServiceDefinition, WhoAmIResponseSchema } from '@ydbjs/api/discovery'
import {
	ClientError,
	ServerError,
	Status,
	createChannel,
	createClient,
	createServer,
} from 'nice-grpc'
import { expect, test } from 'vitest'

import { retry } from './index.ts'

test.for([false, true])(
	'replays an INTERNAL response only when idempotent=%s',
	async (idempotent, tc) => {
		let requests = 0
		let service = { whoAmI: DiscoveryServiceDefinition.whoAmI }
		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())
		server.add(service, {
			async whoAmI() {
				if (++requests === 1)
					throw new ServerError(Status.INTERNAL, 'Request outcome unknown')
				return { $typeName: WhoAmIResponseSchema.typeName }
			},
		})
		let port = await server.listen('127.0.0.1:0')
		let channel = createChannel(`127.0.0.1:${port}`)
		tc.onTestFinished(() => channel.close())
		let client = createClient(service, channel)
		let result = retry({ idempotent, budget: 2, strategy: 0, signal: tc.signal }, (signal) =>
			client.whoAmI({}, { signal })
		)

		let status = await result.then(
			() => Status.OK,
			(error: unknown) => {
				if (error instanceof ClientError) return error.code
				throw error
			}
		)
		expect(status).toBe(idempotent ? Status.OK : Status.INTERNAL)
		expect(requests).toBe(idempotent ? 2 : 1)
	}
)
