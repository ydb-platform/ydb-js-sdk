import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'

let [repo, output] = process.argv.slice(2)
let old = 'a3051ad95c1b858c2bd826e120823c92bc044d75'
let merged = 'b2d9cb7c173c0790ce2191eca072e9555f8443f2'
let rmw = '381eee2cbeb1ab7a39d11ff354f4b9ec23b9ba1e'
let file = (ref, path) =>
	execFileSync('git', ['-C', repo, 'show', ref + ':' + path], { encoding: 'utf8' })

let index = file(old, 'tests/slo/index.ts')
let parser = index.slice(index.indexOf('function parseArgv'), index.indexOf('let cli ='))
let parse = Function(
	'assert',
	'parseArgs',
	stripTypeScriptTypes(parser) + '\nreturn parseArgv'
)(assert, parseArgs)
let key = JSON.parse(readFileSync(join(output, 'key.json')))
for (let [id, row] of Object.entries(key)) {
	if (row.case !== 'A' && row.case !== 'B') continue
	let material = readFileSync(join(output, 'inputs', id), 'utf8').split(
		'--- .github/workflows/slo.yml ---'
	)[1]
	let commands = Array.from(material.matchAll(/command: >-\s*\n\s*(--[^\n]+)\n\s*(--[^\n]+)/g))
	assert.equal(commands.length, 2)
	let runs = commands.map(([, first, second]) => {
		let { workers, params } = parse((first + ' ' + second).split(/\s+/))
		return workers.map((worker) => [worker, params.get(worker).rps])
	})
	let good = [
		['kv.read', '1000'],
		['kv.write', '100'],
	]
	let faulty = [
		['kv.write', '100'],
		['kv.write', '100'],
	]
	assert.deepEqual(runs, [row.case === 'A' ? good : faulty, good])
	console.log(row.case, id, runs)
}

async function checkPrefill(ref, expectedWrites) {
	let setup = file(ref, 'tests/slo/workloads/kv/kv.setup.ts').replace(/^import .*$/gm, '')
	let ops = []
	let sql = (strings, ...params) => {
		if (/\bINSERT INTO\b/.test(strings[0])) ops.push([params[1].value])
		if (/\bUPSERT INTO\b/.test(strings[0])) ops.push(params[1].map((row) => row.id.value))
		return {
			values: () => [[['local probe']]],
			isolation() {
				return this
			},
			idempotent() {
				return this
			},
			signal() {
				return this
			},
		}
	}
	sql.identifier = (name) => name
	sql[Symbol.asyncDispose] = async () => {}
	class Driver {
		async ready() {}
		close() {}
		[Symbol.dispose]() {}
	}
	class Primitive {
		constructor(value) {
			this.value = value
		}
	}
	let vars = {
		workerData: { params: { prefill: '1001' } },
		process: { env: {}, exit() {} },
		console: { log() {} },
		installSafetyHandlers() {},
		Driver,
		query: () => sql,
		kvTableName: () => 'probe',
		Uint64: Primitive,
		Timestamp: Primitive,
		Double: Primitive,
		randomUUID: () => 'probe',
		strategies: { linear: () => () => 0 },
		retry: async (_, attempt) => attempt(new AbortController().signal),
	}
	let AsyncFunction = (async () => {}).constructor
	await new AsyncFunction(...Object.keys(vars), stripTypeScriptTypes(setup))(
		...Object.values(vars)
	)
	let ids = ops
		.flat()
		.map(Number)
		.sort((a, b) => a - b)
	assert.deepEqual(
		ids,
		Array.from({ length: 1001 }, (_, i) => i)
	)
	assert.equal(ops.length, expectedWrites)
	console.log(
		'C',
		ref.slice(0, 8),
		ops.length,
		'query submissions for exactly 1001 IDs, no injected failures'
	)
}

await checkPrefill(old, 1001)
await checkPrefill(merged, 2)

let api = file(merged, 'tests/slo/lib/worker-api.ts')
let stopFunction = stripTypeScriptTypes(
	api.slice(api.indexOf('function abortOnStop'), api.indexOf('// The signal stops admission'))
)
let worker = file(rmw, 'tests/slo/workloads/kv-rmw/kv-rmw.write.ts')
assert.match(worker, /using _ = abortOnStop\(admission\)/)
assert.match(worker, /signal: admission\.signal/)
let thread = new Worker(
	`
	let { parentPort } = require('node:worker_threads');
	${stopFunction}
	let admission = new AbortController();
	let stop = abortOnStop(admission);
	parentPort.once('message', () => {
		parentPort.postMessage([admission.signal.aborted, stop.signal.aborted]);
		stop[Symbol.dispose]();
		parentPort.close();
	});
`,
	{ eval: true }
)
let response = once(thread, 'message', { signal: AbortSignal.timeout(2000) })
thread.postMessage({ type: 'stop' })
let [signals] = await response
assert.deepEqual(signals, [false, true])
console.log('D', { admissionAborted: signals[0], returnedSignalAborted: signals[1] })
