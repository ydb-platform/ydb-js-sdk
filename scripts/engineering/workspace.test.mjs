import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { makeCheckout, prepareSource } from './workspace.mjs'

function git(cwd, ...args) {
	return execFileSync(
		'git',
		[
			'-c',
			'user.name=Test',
			'-c',
			'user.email=test@example.com',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'core.hooksPath=/dev/null',
			...args,
		],
		{ cwd, encoding: 'utf8' }
	).trim()
}

async function fixture(t) {
	let root = await mkdtemp(join(tmpdir(), 'engineering-git-'))
	t.after(() => rm(root, { force: true, recursive: true }))
	let repo = join(root, 'repo')
	await mkdir(repo)
	git(repo, 'init', '--quiet', '--template=', '-b', 'main')
	await writeFile(join(repo, 'file'), 'initial\n')
	git(repo, 'add', 'file')
	git(repo, 'commit', '-qm', 'initial')
	return { root, repo, initial: git(repo, 'rev-parse', 'HEAD') }
}

test('a linked worktree snapshots committed files and each worker owns its refs and objects', async (t) => {
	let { root, repo, initial } = await fixture(t)
	let linked = join(root, 'linked')
	git(repo, 'worktree', 'add', '-q', '--detach', linked, initial)
	await writeFile(join(linked, 'file'), 'snapshot\n')
	git(linked, 'commit', '-qam', 'detached commit')
	let revision = git(linked, 'rev-parse', 'HEAD')
	await writeFile(join(linked, 'file'), 'dirty\n')
	await writeFile(join(linked, 'untracked'), 'untracked')
	let status = git(linked, 'status', '--porcelain')
	let {
		source,
		base,
		revision: actual,
	} = await prepareSource({ repo: linked, dir: join(root, 'source') })
	assert.equal(actual, revision)
	assert.equal(base, null)
	assert.equal(await readFile(join(source, 'file'), 'utf8'), 'snapshot\n')
	await assert.rejects(access(join(source, 'untracked')), { code: 'ENOENT' })
	let worker = await makeCheckout({ source, dir: join(root, 'worker'), revision })
	for (let dir of [source, worker]) {
		assert.ok(statSync(join(dir, '.git')).isDirectory())
		assert.equal(git(dir, 'rev-parse', '--git-common-dir'), '.git')
		assert.equal(git(dir, 'remote'), '')
		assert.equal(git(dir, 'rev-parse', 'HEAD'), revision)
		let objects = join(dir, '.git', 'objects')
		assert.equal(existsSync(join(objects, 'info', 'alternates')), false)
		for (let file of readdirSync(objects, { recursive: true, withFileTypes: true })) {
			if (file.isFile()) assert.equal(statSync(join(file.parentPath, file.name)).nlink, 1)
		}
	}
	git(worker, 'switch', '-qc', 'worker-only')
	git(worker, 'commit', '--allow-empty', '-qm', 'worker change')
	assert.equal(git(source, 'branch', '--list', 'worker-only'), '')
	assert.equal(git(repo, 'branch', '--list', 'worker-only'), '')
	assert.equal(git(linked, 'status', '--porcelain'), status)
	assert.equal(git(linked, 'rev-parse', 'HEAD'), revision)
})

test('an offline PR compares the explicit local head to the common ancestor', async (t) => {
	let { root, repo, initial } = await fixture(t)
	git(repo, 'switch', '-qc', 'feature')
	await writeFile(join(repo, 'file'), 'feature\n')
	git(repo, 'commit', '-qam', 'feature')
	let head = git(repo, 'rev-parse', 'HEAD')
	git(repo, 'switch', '-q', 'main')
	await writeFile(join(repo, 'unrelated'), 'base advanced\n')
	git(repo, 'add', 'unrelated')
	git(repo, 'commit', '-qm', 'advance base')
	let snapshot = await prepareSource({
		repo,
		dir: join(root, 'source'),
		base: 'main',
		ref: 'feature',
	})
	assert.equal(snapshot.revision, head)
	assert.equal(snapshot.base, initial)
	let worker = await makeCheckout({ ...snapshot, dir: join(root, 'worker') })
	assert.equal(git(worker, 'diff', '--name-only', snapshot.base, snapshot.revision), 'file')
})

test('a fork PR uses pinned GitHub metadata and the base repository pull ref', async (t) => {
	let { root, repo, initial } = await fixture(t)
	let fork = join(root, 'fork')
	git(root, 'clone', '-q', '--no-local', repo, fork)
	await writeFile(join(fork, 'file'), 'fork PR\n')
	git(fork, 'commit', '-qam', 'fork-only')
	let head = git(fork, 'rev-parse', 'HEAD')
	git(repo, 'fetch', '-q', fork, 'HEAD:refs/pull/42/head')
	git(repo, 'commit', '--allow-empty', '-qm', 'advance base')
	let baseTip = git(repo, 'rev-parse', 'HEAD')
	let caller = join(root, 'caller')
	git(root, 'clone', '-q', '--no-local', '--single-branch', repo, caller)
	let url = 'https://github.com/acme/sdk.git'
	git(caller, 'remote', 'set-url', 'origin', url)
	let config = join(root, 'gitconfig')
	git(root, 'config', '--file', config, 'url.' + repo + '.insteadOf', url)
	let gh = join(root, 'gh')
	await writeFile(
		gh,
		'#!/bin/sh\n[ "$*" = "pr view 42 --repo github.com/acme/sdk --json headRefOid,baseRefOid" ] || exit 1\necho \'' +
			JSON.stringify({ headRefOid: head, baseRefOid: baseTip }) +
			"'\n",
		{ mode: 0o755 }
	)
	let savedPath = process.env.PATH
	let savedConfig = process.env.GIT_CONFIG_GLOBAL
	process.env.PATH = root + ':' + savedPath
	process.env.GIT_CONFIG_GLOBAL = config
	t.after(() => {
		process.env.PATH = savedPath
		if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
		else process.env.GIT_CONFIG_GLOBAL = savedConfig
	})
	await Promise.all(
		[42, 'https://github.com/acme/sdk/pull/42'].map(async (pr, index) => {
			let { revision, base, source } = await prepareSource({
				repo: caller,
				pr,
				dir: join(root, 'snapshot-' + index),
			})
			assert.equal(revision, head)
			assert.equal(base, initial)
			assert.equal(await readFile(join(source, 'file'), 'utf8'), 'fork PR\n')
		})
	)
	assert.equal(git(caller, 'rev-parse', 'HEAD'), baseTip)
	assert.equal(git(caller, 'for-each-ref', 'refs/pull'), '')
})

test('invalid PRs, conflicting revisions and non-pinned worker revisions are rejected', async (t) => {
	let { root, repo } = await fixture(t)
	let dir = join(root, 'source')
	await Promise.all(
		[0, -3, '1; echo test', 'https://example.com/org/repo/pull/1'].map((pr) =>
			assert.rejects(prepareSource({ repo, dir, pr }), /positive PR number/)
		)
	)
	await assert.rejects(
		prepareSource({ repo, dir, pr: 'https://github.com/other/repo/pull/42' }),
		/does not match/
	)
	await assert.rejects(
		prepareSource({ repo, dir, pr: 1, base: 'HEAD' }),
		/either a GitHub PR or local revisions/
	)
	await assert.rejects(prepareSource({ repo, dir, ref: '--help' }))
	await assert.rejects(makeCheckout({ source: repo, dir, revision: 'HEAD' }), /full commit ID/)
	git(repo, '-c', 'tag.gpgSign=false', 'tag', '-a', 'annotated', '-m', 'tag')
	let tag = git(repo, 'rev-parse', 'refs/tags/annotated')
	await assert.rejects(makeCheckout({ source: repo, dir, revision: tag }), /commit object/)
	await assert.rejects(access(dir), { code: 'ENOENT' })
	await assert.rejects(prepareSource({ repo, dir: repo }), { code: 'EEXIST' })
	assert.equal(await readFile(join(repo, 'file'), 'utf8'), 'initial\n')
})

test('cancellation interrupts in-flight PR discovery and a cancelled worker checkout', async (t) => {
	let { root, repo, initial } = await fixture(t)
	git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/sdk.git')
	let gh = join(root, 'gh')
	await writeFile(gh, '#!/bin/sh\n: > "$0.ready"\nexec sleep 5\n', { mode: 0o755 })
	let savedPath = process.env.PATH
	process.env.PATH = root + ':' + savedPath
	t.after(() => {
		process.env.PATH = savedPath
	})
	let ctrl = new AbortController()
	let started = setInterval(() => {
		if (existsSync(gh + '.ready')) ctrl.abort()
	}, 10)
	t.after(() => clearInterval(started))
	let dir = join(root, 'snapshot')
	await assert.rejects(prepareSource({ repo, dir, pr: 42, signal: ctrl.signal }), {
		name: 'AbortError',
	})
	await assert.rejects(
		makeCheckout({ source: repo, dir, revision: initial, signal: ctrl.signal }),
		{ name: 'AbortError' }
	)
	await assert.rejects(access(dir), { code: 'ENOENT' })
})

test('unrelated revisions explain the failure and release the incomplete destination', async (t) => {
	let { root, repo } = await fixture(t)
	git(repo, 'switch', '-q', '--orphan', 'unrelated')
	git(repo, 'commit', '--allow-empty', '-qm', 'unrelated')
	let dir = join(root, 'snapshot')
	await assert.rejects(prepareSource({ repo, dir, base: 'main' }), /no common ancestor/)
	let { source, revision } = await prepareSource({ repo, dir })
	assert.equal(git(source, 'rev-parse', 'HEAD'), revision)
})
