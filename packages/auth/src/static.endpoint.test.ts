import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { create } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { AuthServiceDefinition, LoginResponseSchema, LoginResultSchema } from '@ydbjs/api/auth'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { createServer } from 'nice-grpc'
import { ServerCredentials } from '@grpc/grpc-js'
import { type TestContext, expect, test } from 'vitest'

import { StaticCredentialsProvider } from './static.ts'

function loginServer(tls?: { key: Buffer; cert: Buffer }) {
	let requests: Array<{ user: string; password: string }> = []
	let server = createServer()
	server.add(
		{ login: AuthServiceDefinition.login },
		{
			async login(request) {
				requests.push({ user: request.user, password: request.password })
				return create(LoginResponseSchema, {
					operation: {
						ready: true,
						status: StatusIds_StatusCode.SUCCESS,
						result: anyPack(
							LoginResultSchema,
							create(LoginResultSchema, { token: 'endpoint-token' })
						),
					},
				})
			},
		}
	)
	let credentials = tls
		? ServerCredentials.createSsl(null, [{ private_key: tls.key, cert_chain: tls.cert }], false)
		: ServerCredentials.createInsecure()
	return {
		requests,
		listen(address: string) {
			return server.listen(address, credentials)
		},
		[Symbol.dispose]() {
			server.forceShutdown()
		},
	}
}

test.for(['http', 'grpc'])('authenticates at the configured %s endpoint', async (protocol, tc) => {
	using peer = loginServer()
	let port = await peer.listen('127.0.0.1:0')
	let provider = new StaticCredentialsProvider(
		{ username: 'test-user', password: 'test-password' },
		`${protocol}://127.0.0.1:${port}`
	)

	expect(await provider.getToken(true, tc.signal)).toBe('endpoint-token')
	expect(peer.requests).toEqual([{ user: 'test-user', password: 'test-password' }])
})

test('authenticates through the configured Unix socket', async (tc) => {
	await using files = {
		path: await mkdtemp(join(tmpdir(), 'ydb-auth-socket-')),
		[Symbol.asyncDispose]() {
			return rm(this.path, { recursive: true, force: true })
		},
	}
	using peer = loginServer()
	let endpoint = `unix://${join(files.path, 'auth.sock')}`
	await peer.listen(endpoint)
	let provider = new StaticCredentialsProvider(
		{ username: 'test-user', password: 'test-password' },
		endpoint
	)

	expect(await provider.getToken(true, tc.signal)).toBe('endpoint-token')
	expect(peer.requests).toHaveLength(1)
})

async function serverCertificate(subjectAltName: string, tc: TestContext) {
	let dir = await mkdtemp(join(tmpdir(), 'ydb-auth-tls-'))
	tc.onTestFinished(() => rm(dir, { recursive: true, force: true }))
	let key = join(dir, 'key.pem')
	let certificatePath = join(dir, 'cert.pem')
	await promisify(execFile)(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-keyout',
			key,
			'-out',
			certificatePath,
			'-subj',
			'/CN=ydb.test',
			'-addext',
			`subjectAltName=${subjectAltName}`,
			'-days',
			'1',
		],
		{ signal: tc.signal }
	)
	return { key: await readFile(key), cert: await readFile(certificatePath), certificatePath }
}

test.for(['grpcs', 'grpc', 'GRPC', 'gRpC', ' grpc'])(
	'authenticates over TLS at a %s endpoint with explicit secure options',
	async (protocol, tc) => {
		let tls = await serverCertificate('DNS:ydb.test', tc)
		using peer = loginServer(tls)
		let port = await peer.listen('127.0.0.1:0')
		let provider = new StaticCredentialsProvider(
			{ username: 'test-user', password: 'test-password' },
			`${protocol}://127.0.0.1:${port}`,
			{ ca: tls.cert },
			{ 'grpc.ssl_target_name_override': 'ydb.test' }
		)

		expect(await provider.getToken(true, tc.signal)).toBe('endpoint-token')
		expect(peer.requests).toHaveLength(1)
	}
)

test.for(['grpcs', 'https'])(
	'authenticates at a %s endpoint using the default trust roots',
	async (scheme, tc) => {
		let tls = await serverCertificate('DNS:localhost', tc)
		using peer = loginServer(tls)
		let port = await peer.listen('localhost:0')

		// Node reads NODE_EXTRA_CA_CERTS at process startup.
		await promisify(execFile)(
			process.execPath,
			[
				fileURLToPath(new URL('../tests/fixtures/default-roots.mjs', import.meta.url)),
				`${scheme}://localhost:${port}`,
			],
			{ signal: tc.signal, env: { ...process.env, NODE_EXTRA_CA_CERTS: tls.certificatePath } }
		)
		expect(peer.requests).toHaveLength(1)
	}
)
