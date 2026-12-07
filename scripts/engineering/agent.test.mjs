import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { constants, createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { askAgent, runCheck } from './agent.mjs'

async function fixture(t, script) {
	let root = await mkdtemp(join(tmpdir(), 'engineering-agent-test-'))
	t.after(() => rm(root, { recursive: true, force: true }))
	await writeFile(join(root, 'codex'), '#!/bin/sh\nset -eu\n' + script, { mode: 0o755 })
	let previous = process.env.PATH
	process.env.PATH = root + ':' + previous
	t.after(() => {
		process.env.PATH = previous
	})
	return root
}

test('only a successful CLI exit and a matching final document complete an agent call', async (t) => {
	let cwd = await fixture(
		t,
		`
		while [ "$1" != -o ]; do shift; done
		cat > "$2"
		echo event
		echo diagnostic >&2
		if [ "$(cat "$2")" = 21 ]; then exit 21; fi
	`
	)
	let schema = {
		type: 'object',
		additionalProperties: false,
		required: ['items'],
		properties: { items: { type: 'array', items: { type: 'integer', enum: [1, 2] } } },
	}
	let inputs = [
		['{"items":[1,2]}', null],
		['', /empty final/],
		['{', /Invalid JSON/],
		['21', /exited with 21/],
		['{}', /Missing required/],
		['{"items":[1.1]}', /Expected integer/],
		['{"items":[3]}', /outside enum/],
		['{"items":[],"extra":1}', /Unexpected property/],
	]
	await Promise.all(
		inputs.map(async ([prompt, error], index) => {
			let dir = join(cwd, String(index))
			await mkdir(dir)
			let call = askAgent({ cwd, dir, prompt, schema })
			if (error) await assert.rejects(call, error)
			else assert.deepEqual(await call, { items: [1, 2] })
			assert.equal(await readFile(join(dir, 'input.md'), 'utf8'), prompt)
			assert.equal(await readFile(join(dir, 'stderr.log'), 'utf8'), 'diagnostic\n')
			assert.equal(await readFile(join(dir, 'events.jsonl'), 'utf8'), 'event\n')
		})
	)
})

test(
	'abort terminates the check and the child it is waiting for',
	{ timeout: 10000 },
	async (t) => {
		let cwd = await fixture(t, 'exec 3>lifetime\nsleep 30 &\necho ready >&3\nwait\n')
		let abort = new AbortController()
		t.after(() => abort.abort())
		let fifo = join(cwd, 'lifetime')
		execFileSync('mkfifo', [fifo])
		let keeper = await open(fifo, constants.O_RDWR)
		let reader = createReadStream(fifo)
		t.after(() => reader.destroy())
		await once(reader, 'open', { signal: t.signal })
		let ready = once(reader, 'data', { signal: t.signal })
		let check = runCheck({ cwd, dir: cwd, command: 'ignored by fixture', signal: abort.signal })
		try {
			await Promise.race([
				ready,
				check.then(() => {
					throw Error('Fixture exited before signalling readiness')
				}),
			])
		} finally {
			await keeper.close()
		}
		// Both the shell and its descendant hold the FIFO open until they exit.
		let ended = once(reader, 'end', { signal: t.signal })
		abort.abort()
		await assert.rejects(check, { name: 'AbortError' })
		await ended
	}
)

test(
	'a local Node image can listen on loopback and write only the candidate checkout',
	{
		skip: !process.env.ENGINEERING_TEST_NODE_IMAGE,
		timeout: 30000,
	},
	async (t) => {
		let root = await mkdtemp(join(tmpdir(), 'engineering-docker-test-'))
		t.after(() => rm(root, { recursive: true, force: true }))
		let cwd = join(root, 'candidate, one')
		let baseline = join(root, 'baseline')
		let result = join(root, 'result.json')
		await Promise.all([mkdir(cwd), mkdir(baseline), writeFile(result, '{}')])
		let command = `set -eu
		test -d "$ENGINEERING_BASELINE"
		test "$(cat "$ENGINEERING_RESULT")" = '{}'
		if touch "$ENGINEERING_BASELINE/extra" || echo x >> "$ENGINEERING_RESULT"; then exit 1; fi
		test ! -S /var/run/docker.sock
		test "$(ls /sys/class/net)" = lo
		node -e 'let s=require("node:net").createServer(c=>c.end());s.listen(0,"127.0.0.1",()=>require("node:net").connect(s.address().port,"127.0.0.1").once("end",()=>s.close()).resume())'
		touch output`
		let check = await runCheck({
			cwd,
			dir: root,
			baseline,
			result,
			command,
			image: process.env.ENGINEERING_TEST_NODE_IMAGE,
			signal: t.signal,
		})
		assert.deepEqual(
			check,
			{ passed: true, exitCode: 0 },
			await readFile(join(root, 'check.log'), 'utf8')
		)
		assert.equal((await stat(join(cwd, 'output'))).uid, process.getuid())
	}
)
