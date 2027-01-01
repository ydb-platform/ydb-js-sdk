import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import type { IExecuteFunctions, INode, INodeExecutionData } from 'n8n-workflow'
import { expect, inject, test } from 'vitest'

import { YdbDatabase, YdbSearch } from '../src/index.js'

// Run the templates' literal YQL in isolated tables. The cache step maps the entire incoming item to Parameters.
function fixture(name: string, tables: string[], signal: AbortSignal) {
	let prefix = 'sample_' + randomUUID().replaceAll('-', '') + '_'

	let { nodes } = JSON.parse(
		readFileSync(
			new URL('../workflows/template-' + name + '.json', import.meta.url),
			'utf8'
		).replaceAll('n8n_', prefix)
	) as { nodes: INode[] }

	let db = new YdbDatabase(),
		search = new YdbSearch()
	let input: INodeExecutionData[] = [{ json: {} }]

	return {
		async run() {
			let results = new Map<string, INodeExecutionData[]>()

			// A step can read the tables created and populated by preceding nodes.
			/* oxlint-disable no-await-in-loop */
			for (let node of nodes.slice(1)) {
				let ctx = {
					getCredentials: async () => ({
						auth: 'anonymous',
						connectionString: inject('connectionString'),
					}),
					getExecutionCancelSignal: () => signal,
					getInputData: () => input,
					getNode: () => node,
					getNodeParameter: (key: string, index: number, fallback: unknown) => {
						let value = node.parameters[key] ?? fallback

						if (value === '={{ $json }}') {
							return input[index]!.json
						}

						if (key === 'maxRows' && value === undefined) {
							return 100
						}

						return value
					},
				} as unknown as IExecuteFunctions

				if (node.type.endsWith('.ydbDatabase')) {
					input = (await db.execute.call(ctx))[0]!
				} else {
					results.set(node.id, (await search.execute.call(ctx))[0]!)
				}
			}
			/* oxlint-enable no-await-in-loop */

			return { input, results }
		},

		async [Symbol.asyncDispose]() {
			using driver = new Driver(inject('connectionString'))
			await using sql = query(driver)

			await Promise.all(
				tables.map((table) =>
					sql`DROP TABLE IF EXISTS ${sql.identifier(prefix + table)}`.signal(
						AbortSignal.timeout(10000)
					)
				)
			)
		},
	}
}

test('cache workflow isolates tenants, rejects expired answers and reuses only compatible results', async ({
	signal,
}) => {
	await using workflow = fixture('cache', ['sample_answers', 'sample_embeddings'], signal)

	let { input } = await workflow.run()

	expect(input).toHaveLength(10)
	expect(input.filter((item) => item.json.checkPassed !== true)).toEqual([])
	expect(input.filter((item) => item.json.embeddingHit)).toHaveLength(7)
	expect(
		input
			.filter((item) => item.json.cachedAnswer != null)
			.map((item) => item.json.scenario)
			.sort()
	).toEqual(['paraphrase', 'same question'])
})

test.runIf(process.env.YDB_SEARCH_HYBRID === '1')(
	'ranking workflow gives the product code more weight in hybrid mode',
	async ({ signal }) => {
		await using workflow = fixture('ranking', ['rank_demo'], signal)

		let { results } = await workflow.run()

		expect(results.get('rank-fulltext')?.[0]?.json.id).toBe('1')
		expect(results.get('rank-knn')?.[0]?.json.id).toBe('2')
		expect(results.get('rank-ann')?.[0]?.json.id).toBe('2')
		expect(results.get('rank-hybrid')?.[0]?.json.id).toBe('1')
	}
)
