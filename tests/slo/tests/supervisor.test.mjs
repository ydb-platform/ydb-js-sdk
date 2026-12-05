import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createGate } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

async function metricsEndpoint(t) {
	let collector = createServer((request, response) => {
		request.resume()
		request.on('end', () => {
			response.writeHead(200, { 'content-type': 'application/x-protobuf' })
			response.end()
		})
	})
	collector.listen(0, '127.0.0.1')
	await once(collector, 'listening')
	t.after(async () => {
		collector.closeAllConnections()
		await new Promise((resolve) => collector.close(resolve))
	})
	return `http://127.0.0.1:${collector.address().port}/v1/metrics`
}

for (let [name, seconds, workerCode, expected] of [
	['propagates a worker failure while stopping', '1', 7, 1],
	['keeps running at zero duration until interrupted', '0', 0, 0],
	['stops cleanly at the configured deadline', '1', 0, 0],
	['ends the run on a worker integrity failure without restarting', '5', 65, 1],
	['retains a KV worker failure through a restart and the full window', '2', 'restart', 1],
]) {
	test(name, { timeout: 15_000 }, async (t) => {
		let dir = await mkdtemp(join(tmpdir(), 'slo-supervisor-'))
		t.after(() => rm(dir, { recursive: true, force: true }))
		await copyFile(new URL('../dist/index.js', import.meta.url), join(dir, 'index.js'))
		await writeFile(join(dir, 'package.json'), '{"type":"module"}')
		let worker = workerCode === 'restart' ? 'kv.probe' : 'probe'
		await writeFile(
			join(dir, `${worker}.js`),
			`
			import { existsSync, writeFileSync } from 'node:fs'
			if (process.env.PROBE_EXIT === 'restart' && !existsSync('restarted')) {
				writeFileSync('restarted', '')
				process.exit(7)
			}
			if (Number(process.env.PROBE_EXIT) === 65) process.exit(65)
			let { parentPort } = await import('node:worker_threads')
			parentPort.on('message', (data) => {
				if (data.type === 'stop') {
					if ((process.env.WORKLOAD_DURATION !== '0') !== (data.reason === 'duration elapsed')) process.exit(9)
					parentPort.close()
					process.exit(process.env.PROBE_EXIT === 'restart' ? 0 : Number(process.env.PROBE_EXIT))
				}
			})
			console.log('WORKER_READY')
		`
		)

		let endpoint = await metricsEndpoint(t)
		let proc = spawn(process.execPath, ['index.js', `--worker=${worker}`], {
			cwd: dir,
			env: {
				...process.env,
				WORKLOAD_DURATION: seconds,
				WORKLOAD_REF: 'supervisor-test',
				PROBE_EXIT: String(workerCode),
				OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
			signal: t.signal,
		})
		let sent = false
		let stdout = '',
			stderr = ''
		proc.stdout.on('data', (chunk) => {
			stdout += chunk
			if (seconds === '0' && !sent && stdout.includes('WORKER_READY')) {
				sent = true
				proc.kill('SIGTERM')
			}
		})
		proc.stderr.on('data', (chunk) => {
			stderr += chunk
		})
		let [exitCode] = await once(proc, 'close')
		assert.equal(exitCode, expected, stdout + stderr)
		if (seconds === '0') assert.doesNotMatch(stdout, /duration elapsed/)
		if (workerCode === 'restart') {
			assert.match(stderr, /restart 1\/3/)
			assert.match(stdout, /duration elapsed/)
		}
		if (workerCode === 65) {
			assert.match(stderr, /reported an integrity failure/)
			assert.doesNotMatch(stderr, /restart/)
		}
	})
}

test(
	'reports a setup error even when the worker would otherwise exit naturally',
	{ timeout: 10_000 },
	async (t) => {
		let endpoint = await metricsEndpoint(t)
		let index = fileURLToPath(new URL('../dist/index.js', import.meta.url))
		await assert.rejects(
			promisify(execFile)(
				process.execPath,
				[index, '--setup=topic.setup', '--topic.setup.partitions=0'],
				{
					env: { ...process.env, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint },
					timeout: 8000,
				}
			),
			{
				code: 1,
				stderr: /partitions must be a positive integer[\s\S]*setup failed with code 1/,
			}
		)
	}
)

test('delivers stop to a worker that is still starting', { timeout: 15_000 }, async (t) => {
	let dir = await mkdtemp(join(tmpdir(), 'slo-supervisor-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	await copyFile(new URL('../dist/index.js', import.meta.url), join(dir, 'index.js'))
	await writeFile(join(dir, 'package.json'), '{"type":"module"}')
	await writeFile(
		join(dir, 'probe.js'),
		`
		import { createConnection } from 'node:net'
		import { once } from 'node:events'
		import { parentPort } from 'node:worker_threads'
		let socket = createConnection(Number(process.env.STARTUP_PORT), '127.0.0.1')
		await once(socket, 'connect')
		await once(socket, 'data')
		socket.destroy()
		parentPort.once('message', (message) => process.exit(message.type === 'stop' ? 0 : 1))
	`
	)
	let endpoint = await metricsEndpoint(t)
	let gate = createGate()
	gate.listen(0, '127.0.0.1')
	await once(gate, 'listening')
	t.after(() => gate.close())
	let connecting = once(gate, 'connection')
	let proc = spawn(process.execPath, ['index.js', '--worker=probe'], {
		cwd: dir,
		env: {
			...process.env,
			WORKLOAD_DURATION: '0',
			STARTUP_PORT: String(gate.address().port),
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
		signal: t.signal,
	})
	let exit = once(proc, 'close')
	let stopping = once(proc.stderr, 'data')
	let [socket] = await connecting
	proc.kill('SIGTERM')
	let [message] = await stopping
	assert.match(String(message), /SIGTERM/)
	socket.end('continue')
	let [code] = await exit
	assert.equal(code, 0)
})

test(
	'Bun KV worker releases its resources before exiting after a startup deadline',
	{ timeout: 15_000 },
	async (t) => {
		// Accept the connection without completing the HTTP/2 handshake.
		let peer = createGate((socket) => t.after(() => socket.destroy()))
		peer.listen(0, '127.0.0.1')
		await once(peer, 'listening', { signal: t.signal })
		t.after(() => peer.close())

		let endpoint = await metricsEndpoint(t)
		let index = fileURLToPath(new URL('../dist/index.js', import.meta.url))
		let proc = spawn('bun', [index, '--worker=kv.read'], {
			env: {
				...process.env,
				WORKLOAD_DURATION: '1',
				YDB_CONNECTION_STRING: `grpc://localhost:${peer.address().port}/local`,
				OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint,
			},
			stdio: ['ignore', 'ignore', 'pipe'],
			signal: t.signal,
		})
		let stderr = ''
		proc.stderr.on('data', (data) => {
			stderr += data
		})
		let [code] = await once(proc, 'close')
		assert.equal(code, 1, stderr)
		assert.match(stderr, /driver was not ready before the measurement window ended/)
		assert.doesNotMatch(stderr, /terminating/)
	}
)
