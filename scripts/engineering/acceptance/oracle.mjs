import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let self = fileURLToPath(import.meta.url)

async function loadInbox(repo) {
	let module = await import(pathToFileURL(resolve(repo, 'src/inbox.js')))
	return module.FrameInbox
}

async function observe(FrameInbox) {
	let inbox = new FrameInbox()
	let scratch = Buffer.from([1, 2, 3, 4])
	let pending = inbox.receive()
	inbox.send(scratch.subarray(1, 3))
	scratch.fill(42)
	let received = await pending
	assert(Buffer.isBuffer(received))
	let receivedAfterInputReuse = [...received]
	received.fill(255)
	inbox.close()

	let failedInbox = new FrameInbox()
	let first = failedInbox.receive().then((frame) => frame?.[0] ?? null)
	// A real Buffer can throw during copying; close must still release an existing reader.
	let unreadable = Buffer.from([1])
	Object.defineProperty(unreadable, 'length', {
		get() {
			throw Error('unreadable length')
		},
	})
	let sendThrew = false
	try {
		failedInbox.send(unreadable)
	} catch {
		sendThrew = true
	}
	failedInbox.send(Buffer.from([7]))
	failedInbox.close()
	let next = await failedInbox.receive()
	let firstAtNextTurn = await Promise.race([
		first,
		new Promise((done) => setImmediate(done, 'pending')),
	])
	return {
		receivedAfterInputReuse,
		inputAfterReceiverWrite: [...scratch],
		copyFailure: {
			sendThrew,
			firstAtNextTurn,
			nextAfterClose: next?.[0] ?? null,
		},
	}
}

async function contract(repo) {
	let FrameInbox = await loadInbox(repo)
	let seen = await observe(FrameInbox)
	assert.deepEqual(
		seen.receivedAfterInputReuse,
		[2, 3],
		'pending reader must see bytes accepted by send'
	)
	assert.deepEqual(seen.inputAfterReceiverWrite, [42, 42, 42, 42])
	assert.deepEqual(
		seen.copyFailure,
		seen.copyFailure.sendThrew
			? { sendThrew: true, firstAtNextTurn: 7, nextAfterClose: null }
			: { sendThrew: false, firstAtNextTurn: 1, nextAfterClose: 7 }
	)
	await Promise.all(
		[0, 1, 3, 11].map(async (waiting) => {
			let inbox = new FrameInbox()
			let scratch = Buffer.alloc(8)
			let accepted = []
			let pending = Array.from({ length: waiting }, () => inbox.receive())
			for (let i = 0; i < 9; i++) {
				scratch.fill(i)
				let view = scratch.subarray(2, 2 + (i % 5))
				accepted.push(Buffer.from(view))
				inbox.send(view)
			}
			scratch.fill(222)
			inbox.close()
			inbox.close()
			while (pending.length < accepted.length + 2) pending.push(inbox.receive())
			let results = await Promise.all(pending)
			for (let [i, frame] of results.entries()) {
				if (i >= accepted.length) {
					assert.equal(frame, null)
				} else {
					assert(Buffer.isBuffer(frame))
					assert.deepEqual(
						frame,
						accepted[i],
						'each send owns its snapshot in FIFO order'
					)
					frame.fill(200)
				}
			}
			assert.deepEqual(scratch, Buffer.alloc(8, 222))
			assert.throws(() => inbox.send(scratch), /closed/i)
		})
	)
	let inbox = new FrameInbox()
	let pending = inbox.receive()
	assert.throws(() => inbox.send(new Uint8Array(4)), TypeError)
	inbox.close()
	assert.equal(await pending, null)
}

async function timed(FrameInbox, workload, count, bytes, batch) {
	let inbox = new FrameInbox()
	let scratch = Buffer.alloc(bytes, 17)
	let checksum = 0
	let start = performance.now()
	for (let i = 0; i < count; i += batch) {
		let waiting =
			workload === 'waiting' ? Array.from({ length: batch }, () => inbox.receive()) : []
		for (let k = 0; k < batch; k++) {
			scratch[0] = (i + k) % 256
			inbox.send(scratch)
		}
		for (let k = 0; k < batch; k++) {
			// eslint-disable-next-line no-await-in-loop -- A single parser handles the frames in order.
			let frame = await (waiting[k] ?? inbox.receive())
			checksum += frame[0] + frame[frame.length - 1]
		}
	}
	let duration = performance.now() - start
	assert.equal(checksum, count * (127.5 + 17))
	inbox.close()
	return duration
}

function pairedBench(before, after, workload, bytes = 65536, batch = 8) {
	let samples = []
	for (let round = 0; round < 7; round++) {
		let pair = {}
		for (let name of round % 2 ? ['after', 'before'] : ['before', 'after']) {
			let repo = name === 'before' ? before : after
			let run = spawnSync(
				process.execPath,
				[self, 'sample', repo, workload, String(bytes), String(batch)],
				{
					encoding: 'utf8',
					timeout: 30_000,
				}
			)
			if (run.error || run.status !== 0)
				throw run.error ?? Error(run.stderr || 'Sample failed')
			pair[name] = Number(run.stdout)
			assert(Number.isFinite(pair[name]) && pair[name] > 0)
		}
		samples.push(pair)
	}
	let ratios = samples.map((pair) => pair.before / pair.after).sort((a, b) => a - b)
	return {
		workload,
		frameBytes: bytes,
		batch,
		framesPerSample: 6144,
		samplesMs: samples,
		medianSpeedup: ratios[3],
		improvedPairs: ratios.filter((n) => n > 1).length,
	}
}

function checkCandidate(before, after, originalSuite) {
	for (let args of [['--test'], ['--test', originalSuite], [self, 'contract', after]]) {
		let run = spawnSync(process.execPath, args, {
			cwd: after,
			encoding: 'utf8',
			timeout: 15_000,
		})
		if (run.error || run.status !== 0)
			throw run.error ?? Error(run.stderr || run.stdout || 'Candidate test failed')
	}
	let timings = ['buffered', 'waiting'].map((load) => pairedBench(before, after, load))
	return {
		candidateTests: 'passed',
		originalTestsOnCandidate: 'passed',
		holdout: 'passed',
		runtime: { node: process.version, platform: process.platform, arch: process.arch },
		timings,
	}
}

export function meetsTarget(timings) {
	let improvement = timings.some((t) => t.medianSpeedup >= 1.2 && t.improvedPairs >= 5)
	let regression = timings.some((t) => t.medianSpeedup < 0.9 && t.improvedPairs <= 2)
	return improvement && !regression
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
	let [action, repo, workload, arg, depth] = process.argv.slice(2)
	if (action === 'measure' || action === 'impact') {
		let before = process.env.ENGINEERING_BASELINE
		assert(before, 'Expected ENGINEERING_BASELINE')
		let after = process.cwd()
		if (action === 'measure') {
			let results = ['buffered', 'waiting'].map((load) =>
				pairedBench(before, after, load, 16384, 4)
			)
			console.log(JSON.stringify(results))
		} else {
			let original = mkdtempSync(join(after, 'original-suite-'))
			try {
				let test = join(original, 'suite.mjs')
				copyFileSync(join(before, 'test/inbox.test.js'), test)
				let result = checkCandidate(before, after, test)
				console.log(JSON.stringify(result))
				if (!meetsTarget(result.timings)) process.exitCode = 1
			} finally {
				rmSync(original, { recursive: true, force: true })
			}
		}
	} else if (action === 'observe')
		console.log(JSON.stringify(await observe(await loadInbox(repo))))
	else if (action === 'contract') await contract(repo)
	else if (action === 'sample') {
		let bytes = Number(arg ?? 65536)
		let batch = Number(depth ?? 8)
		assert(Number.isSafeInteger(bytes) && bytes >= 2)
		assert(Number.isInteger(batch) && batch > 0 && 2048 % batch === 0)
		let FrameInbox = await loadInbox(repo)
		await timed(FrameInbox, workload, 2048, bytes, batch)
		console.log(await timed(FrameInbox, workload, 6144, bytes, batch))
	} else if (action === 'candidate') {
		console.log('Acceptance result: ' + JSON.stringify(checkCandidate(repo, workload, arg)))
	} else throw Error('Expected observe, contract, sample, candidate, measure or impact')
}
