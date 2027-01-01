import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { IWorkflowBase } from 'n8n-workflow'
import { expect, test } from 'vitest'

import * as entries from './index.js'

let root = join(import.meta.dirname, '..')
let manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
let workflowDir = join(root, 'workflows')

test('each example uses registered nodes, valid connections and no saved credentials', () => {
	let registered = new Set<string>()

	for (let path of manifest.n8n.nodes as string[]) {
		let type = path.split('/').at(-1)!.split('.')[0]!
		let Node = Object.values(entries).find((entry) => entry.name === type)

		if (!Node) {
			throw new Error('Missing n8n export ' + type)
		}

		let node = new Node()

		if (!('description' in node)) {
			throw new Error(`Invalid node entry: ${type}`)
		}

		registered.add(manifest.name + '.' + node.description.name)
	}

	let used = new Set<string>()

	for (let file of readdirSync(workflowDir).filter((name) => name.endsWith('.json'))) {
		let flow = JSON.parse(readFileSync(join(workflowDir, file), 'utf8')) as IWorkflowBase
		let names = new Set(flow.nodes.map((node) => node.name))

		expect(names.size, file).toBe(flow.nodes.length)
		expect(flow.active, file).toBe(false)

		for (let node of flow.nodes) {
			expect(node.credentials, file).toBeUndefined()

			if (node.type.startsWith('@ydbjs/')) {
				used.add(node.type)
			}
		}

		for (let [source, connections] of Object.entries(flow.connections)) {
			expect(names.has(source), file).toBe(true)

			for (let outputs of Object.values(connections)) {
				for (let link of outputs.flat().filter((entry) => entry !== null)) {
					expect(names.has(link.node), file).toBe(true)
				}
			}
		}
	}

	expect(used).toEqual(registered)
})
