import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

for (let [name, seconds, workerCode, expected] of [
	['propagates a worker failure while stopping', '1', 7, 1],
	['keeps running at zero duration until interrupted', '0', 0, 0],
	['stops cleanly at the configured deadline', '1', 0, 0],
	['rejects an invalid duration before starting workers', 'invalid', 0, 2],
]) {
	test(name, { timeout: 15_000 }, async (t) => {
		let dir = await mkdtemp(join(tmpdir(), 'slo-supervisor-'))
		t.after(() => rm(dir, { recursive: true, force: true }))
		await copyFile(new URL('../dist/index.js', import.meta.url), join(dir, 'index.js'))
		await writeFile(join(dir, 'package.json'), '{"type":"module"}')
		await writeFile(
			join(dir, 'probe.js'),
			`
			let channel = new BroadcastChannel('slo-workload-control')
			channel.onmessage = ({ data }) => {
				if (data.type === 'stop') {
					channel.close()
					process.exit(Number(process.env.PROBE_EXIT))
				}
			}
			console.log('WORKER_READY')
		`
		)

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
		let proc = spawn(process.execPath, ['index.js', '--worker=probe'], {
			cwd: dir,
			env: {
				...process.env,
				WORKLOAD_DURATION: seconds,
				WORKLOAD_REF: 'supervisor-test',
				PROBE_EXIT: String(workerCode),
				OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:
					'http://127.0.0.1:' + collector.address().port + '/v1/metrics',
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
	})
}
