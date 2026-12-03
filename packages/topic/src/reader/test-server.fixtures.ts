import { once } from 'node:events'
import { TopicServiceDefinition } from '@ydbjs/api/topic'
import { createServer } from 'nice-grpc'

// nice-grpc registers every method in the definition and requires its implementation.
export let readService = { streamRead: TopicServiceDefinition.streamRead }
export let transactionReadService = {
	...readService,
	updateOffsetsInTransaction: TopicServiceDefinition.updateOffsetsInTransaction,
}
export let writeService = { streamWrite: TopicServiceDefinition.streamWrite }

// Keep the response half open after request EOF until grpc-js reports client cancellation.
export async function waitForPeerCancellation(signal: AbortSignal): Promise<void> {
	if (!signal.aborted) await once(signal, 'abort')
}

export function createTopicTestServer(options?: Parameters<typeof createServer>[0]) {
	let server = createServer(options)
	return Object.assign(server, { [Symbol.dispose]: () => server.forceShutdown() })
}
