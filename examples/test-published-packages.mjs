import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

let source = process.env.PACKAGE_SOURCE
assert.ok(source === 'preview' || source === 'npm', 'PACKAGE_SOURCE must be preview or npm')

let previews = new Map()
let versions = new Map()
if (source === 'preview') {
	assert.ok(process.env.PREVIEW_PACKAGES?.trim(), 'Missing preview package URLs')
	assert.ok(process.env.PREVIEW_VERSION, 'Missing preview version')
	for (let locator of process.env.PREVIEW_PACKAGES.trim().split(/\s+/)) {
		let separator = locator.indexOf('@', 1)
		assert.ok(separator > 0, `Invalid preview locator: ${locator}`)
		let name = locator.slice(0, separator)
		previews.set(name, locator.slice(separator + 1))
		versions.set(name, process.env.PREVIEW_VERSION)
	}
} else {
	for (let manifest of globSync('{packages,third-parties}/*/package.json', {
		cwd: join(import.meta.dirname, '..'),
	})) {
		let { name, version } = JSON.parse(
			readFileSync(join(import.meta.dirname, '..', manifest), 'utf8')
		)
		versions.set(name, version)
	}
}

for (let manifest of globSync('*/package.json', { cwd: import.meta.dirname }).sort()) {
	let cwd = join(import.meta.dirname, dirname(manifest))
	let { dependencies, scripts } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
	let sdk = Object.keys(dependencies ?? {}).filter((name) => name.startsWith('@ydbjs/'))
	let packages =
		source === 'preview'
			? sdk.map((name) => {
					assert.ok(previews.has(name), `Missing preview for ${name} in ${manifest}`)
					return name + '@' + previews.get(name)
				})
			: []

	console.log(`Testing ${manifest} with packages from ${source}`)
	let npm = ['--prefix', cwd, '--workspaces=false']
	execFileSync(
		'npm',
		[...npm, 'install', '--no-save', '--no-audit', '--no-fund', '--prefer-online', ...packages],
		{
			stdio: 'inherit',
			env: { ...process.env, npm_config_registry: 'https://registry.npmjs.org/' },
		}
	)
	let lock = JSON.parse(readFileSync(join(cwd, 'node_modules/.package-lock.json'), 'utf8'))
	for (let name of sdk) {
		assert.ok(lock.packages['node_modules/' + name], `Missing ${name} in ${manifest}`)
	}
	for (let [path, pkg] of Object.entries(lock.packages)) {
		let name = path.split('node_modules/').at(-1)
		if (name.startsWith('@ydbjs/')) {
			assert.equal(
				pkg.version,
				versions.get(name),
				`Unexpected version for ${path} in ${manifest}`
			)
			if (source === 'preview') {
				assert.equal(
					pkg.resolved,
					previews.get(name),
					`Unexpected URL for ${path} in ${manifest}`
				)
			} else {
				assert.equal(
					new URL(pkg.resolved).origin,
					'https://registry.npmjs.org',
					`Unexpected registry for ${path} in ${manifest}`
				)
			}
		}
	}
	execFileSync('npm', [...npm, scripts.test ? 'test' : 'start'], { stdio: 'inherit' })
}
