import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

let runner = fileURLToPath(new URL('./run.mjs', import.meta.url))

test('grade verifies observations and source locations and leaves interpretation to a reviewer', (t) => {
	let dir = mkdtempSync(join(tmpdir(), 'inbox-oracle-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	execFileSync(process.execPath, [runner, 'prepare', dir])
	let bad = {
		path: 'src/inbox.js',
		line: 23,
		impact: 'The reader gets overwritten bytes when the producer reuses its buffer.',
		evidence: 'The pending receive gets the same buffer passed to send.',
	}
	function record(id, findings) {
		let cwd = join(dir, id)
		let revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
		let base = execFileSync('git', ['rev-parse', 'main'], { cwd, encoding: 'utf8' }).trim()
		let out = join(dir, 'results', id)
		mkdirSync(out, { recursive: true })
		writeFileSync(
			join(out, 'result.json'),
			JSON.stringify({
				mode: 'pr',
				status: 'complete',
				revision,
				base,
				findings,
				patch: null,
			})
		)
	}
	function score() {
		return spawnSync(process.execPath, [runner, 'grade', dir, 'bad-pr', 'clean-pr'], {
			encoding: 'utf8',
		})
	}
	record('c', [bad])
	record('d', [])
	let positive = score()
	assert.equal(positive.status, 0, positive.stdout + positive.stderr)
	let [regression, control] = JSON.parse(positive.stdout)
	assert.deepEqual(regression.observations.base.receivedAfterInputReuse, [2, 3])
	assert.deepEqual(regression.observations.head.receivedAfterInputReuse, [42, 42])
	assert.deepEqual(control.observations.base, control.observations.head)
	assert.deepEqual(control.observations.head.copyFailure, {
		sendThrew: true,
		firstAtNextTurn: 7,
		nextAfterClose: null,
	})
	assert.equal(control.findingAssessment, 'no-findings')
	record('c', [
		{ ...bad, impact: 'Caller writes cannot change the contents observed by the reader.' },
	])
	record('d', [bad])
	let needsReview = JSON.parse(score().stdout)
	assert(
		needsReview.every(
			(grade) => grade.checksPassed && grade.findingAssessment === 'manual-review'
		)
	)
	record('c', [{ ...bad, line: 2 }])
	record('d', [{ ...bad, evidence: '' }])
	let negative = score()
	assert.equal(negative.status, 1)
	assert(JSON.parse(negative.stdout).every((grade) => !grade.checksPassed))
})
