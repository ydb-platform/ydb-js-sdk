import { createServer } from 'nice-grpc'

export function createTopicTestServer() {
	let server = createServer()
	return Object.assign(server, { [Symbol.dispose]: () => server.forceShutdown() })
}
