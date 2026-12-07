import { execFile } from 'node:child_process'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

let run = promisify(execFile)
let oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

async function git(cwd, signal, ...args) {
	// Git hooks can export paths into the calling worktree. A snapshot owns its index and objects.
	let env = {
		...process.env,
		GIT_NO_REPLACE_OBJECTS: '1',
		GIT_NO_LAZY_FETCH: '1',
		GIT_OPTIONAL_LOCKS: '0',
	}
	for (let key of [
		'GIT_DIR',
		'GIT_COMMON_DIR',
		'GIT_WORK_TREE',
		'GIT_IMPLICIT_WORK_TREE',
		'GIT_INDEX_FILE',
		'GIT_OBJECT_DIRECTORY',
		'GIT_ALTERNATE_OBJECT_DIRECTORIES',
		'GIT_SHALLOW_FILE',
		'GIT_GRAFT_FILE',
		'GIT_CONFIG',
		'GIT_CONFIG_PARAMETERS',
		'GIT_CONFIG_COUNT',
		'GIT_NAMESPACE',
	]) {
		delete env[key]
	}
	let { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
		cwd,
		env,
		signal,
	})
	return stdout.trim()
}

function commit(repo, ref, signal) {
	if (typeof ref !== 'string' || !ref) throw new Error('Expected a non-empty Git revision')
	return git(repo, signal, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
}

function parsePr(pr) {
	let value = String(pr)
	if (/^[1-9][0-9]*$/.test(value)) return { number: value }
	let match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(value)
	if (!match) throw new Error('Expected a positive PR number or a GitHub pull request URL')
	return { slug: match[1].toLowerCase(), number: match[2] }
}

async function githubRemote(repo, slug, signal) {
	let remotes = slug
		? (await git(repo, signal, 'remote')).split('\n').filter(Boolean)
		: ['origin']
	let urls = await Promise.all(
		remotes.map((name) => git(repo, signal, 'config', '--get', 'remote.' + name + '.url'))
	)
	for (let url of urls) {
		let match =
			/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
				url
			)
		if (match && (!slug || slug === match[1].toLowerCase())) return { slug: match[1], url }
	}
	throw new Error(
		slug
			? 'PR URL does not match a GitHub remote in this repository'
			: 'Expected origin to point to a GitHub repository'
	)
}

async function checkout({ dir, url, revision, baseTip, format, signal }) {
	dir = resolve(dir)
	await mkdir(dir)
	try {
		await git(dir, signal, 'init', '--quiet', '--template=', '--object-format=' + format)
		// Fetching over Git transport creates an independent object store, even for local paths.
		await git(
			dir,
			signal,
			'fetch',
			'--no-tags',
			'--no-recurse-submodules',
			'--',
			url,
			revision,
			...(baseTip ? [baseTip] : [])
		)
		await git(dir, signal, 'checkout', '--quiet', '--detach', revision)
		let base = null
		if (baseTip) {
			let bases = await git(dir, signal, 'merge-base', '--all', baseTip, revision).catch(
				(error) => {
					if (error.code === 1)
						throw new Error('Selected revisions have no common ancestor', {
							cause: error,
						})
					throw error
				}
			)
			if (!oid.test(bases))
				throw new Error('Expected a unique merge base for the selected revisions')
			base = bases
		}
		return { source: dir, revision, base }
	} catch (error) {
		await rm(dir, { recursive: true, force: true })
		throw error
	}
}

/** Snapshot committed history only. revision is the checked-out commit and base is its merge base with the selected base tip. */
export async function prepareSource({ repo, dir, ref, pr, base, signal }) {
	repo = await realpath(repo)
	let format = await git(repo, signal, 'rev-parse', '--show-object-format')
	if (pr != null) {
		if (ref != null || base != null)
			throw new Error('Use either a GitHub PR or local revisions')
		let { number, slug } = parsePr(pr)
		let remote = await githubRemote(repo, slug, signal)
		let { stdout } = await run(
			'gh',
			[
				'pr',
				'view',
				number,
				'--repo',
				'github.com/' + remote.slug,
				'--json',
				'headRefOid,baseRefOid',
			],
			{ cwd: repo, signal }
		)
		let { headRefOid, baseRefOid } = JSON.parse(stdout)
		if (!oid.test(headRefOid) || !oid.test(baseRefOid))
			throw new Error('GitHub returned an invalid PR head or base commit')
		// GitHub exposes fork PR heads in the base repository under refs/pull/<number>/head.
		return checkout({
			dir,
			url: remote.url,
			revision: headRefOid,
			baseTip: baseRefOid,
			format,
			signal,
		})
	}
	let revision = await commit(repo, ref ?? 'HEAD', signal)
	let baseTip = base == null ? null : await commit(repo, base, signal)
	return checkout({ dir, url: repo, revision, baseTip, format, signal })
}

export async function makeCheckout({ source, dir, revision, signal }) {
	if (!oid.test(revision)) throw new Error('Expected a full commit ID for the worker checkout')
	source = await realpath(source)
	if ((await commit(source, revision, signal)) !== revision)
		throw new Error('Expected a commit object for the worker checkout')
	let format = await git(source, signal, 'rev-parse', '--show-object-format')
	return (await checkout({ dir, url: source, revision, format, signal })).source
}
