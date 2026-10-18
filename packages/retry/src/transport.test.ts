import { DiscoveryServiceDefinition, WhoAmIResponseSchema } from '@ydbjs/api/discovery'
import { Client, RpcError, Server, Status, createServiceClient } from '@ydbjs/grpc'
import { expect, test } from 'vitest'

import { retry } from './index.ts'

test.for([false, true])(
	'replays an INTERNAL response only when idempotent=%s',
	async (idempotent, tc) => {
		let requests = 0
		let service = { whoAmI: DiscoveryServiceDefinition.whoAmI }
		using server = new Server()
		server.add(service, {
			async whoAmI() {
				if (++requests === 1)
					throw new RpcError(Status.INTERNAL, 'Request outcome unknown')
				return { $typeName: WhoAmIResponseSchema.typeName }
			},
		})
		let port = await server.listen('127.0.0.1:0')
		using channel = new Client(`http://127.0.0.1:${port}`)
		let client = createServiceClient(service, channel)
		let result = retry({ idempotent, budget: 2, strategy: 0, signal: tc.signal }, (signal) =>
			client.whoAmI({}, { signal })
		)

		let status = await result.then(
			() => Status.OK,
			(error: unknown) => {
				if (error instanceof RpcError) return error.code
				throw error
			}
		)
		expect(status).toBe(idempotent ? Status.OK : Status.INTERNAL)
		expect(requests).toBe(idempotent ? 2 : 1)
	}
)
