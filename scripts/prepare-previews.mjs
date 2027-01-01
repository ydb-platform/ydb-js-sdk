import { globSync, readFileSync, writeFileSync } from 'node:fs'

let [version, sha] = process.argv.slice(2)
let repository = process.env.GITHUB_REPOSITORY
if (!repository || !version || !sha)
	throw new Error('Expected a repository, version and commit SHA')

for (let file of globSync('{packages,third-parties}/*/package.json')) {
	let pkg = JSON.parse(readFileSync(file, 'utf8'))
	pkg.version = version

	// npm fetches missing peers from the registry even with --peerDeps.
	// Match the commit URLs that pkg-pr-new --no-compact uses for dependencies.
	for (let name of Object.keys(pkg.peerDependencies ?? {})) {
		if (name.startsWith('@ydbjs/')) {
			pkg.peerDependencies[name] = `https://pkg.pr.new/${repository}/${name}@${sha}`
		}
	}
	writeFileSync(file, JSON.stringify(pkg, null, '\t') + '\n')
}
