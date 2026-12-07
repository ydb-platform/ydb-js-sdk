import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

test('ships the documented assistant templates and security guide in the npm package', () => {
	let cwd = fileURLToPath(new URL('../', import.meta.url))
	let packed = execFileSync(
		'npm',
		['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
		{
			cwd,
			encoding: 'utf8',
		}
	)
	let [archive] = JSON.parse(packed) as [{ files: { path: string }[] }]
	expect(archive.files.map((file) => file.path)).toEqual(
		expect.arrayContaining([
			'SECURITY.md',
			'ai-instructions/.ai-instructions.example.md',
			'ai-instructions/.copilot-instructions.example.md',
			'ai-instructions/.cursorrules.example',
			'ai-instructions/.instructions.example.md',
		])
	)
})
