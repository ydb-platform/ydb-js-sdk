import { sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'
import {
	createTable,
	fulltextIndex,
	fulltextMatch,
	indexView,
	text,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('n-grams find substrings and edge n-grams complete tokens inside a field', async ({
	signal,
}) => {
	await using db = drizzle(inject('connectionString'))
	let docs = ydbTable(
		'ft_ngram_' + crypto.randomUUID().replaceAll('-', ''),
		{
			id: uint64().primaryKey(),
			body: text().notNull(),
		},
		(t) => [
			fulltextIndex('substring', { mode: 'plain', ngram: { minLength: 2, maxLength: 8 } }).on(
				t.body
			),
			fulltextIndex('complete', {
				mode: 'plain',
				ngram: { minLength: 2, maxLength: 8, edge: true },
			}).on(t.body),
		]
	)
	await db.execute(createTable(docs), { signal })
	try {
		await db
			.insert(docs)
			.values([
				{ id: 1n, body: 'Welcome search' },
				{ id: 2n, body: 'research' },
				{ id: 3n, body: 'Search engine' },
				{ id: 4n, body: 'Seaside' },
			])
			.execute({ signal })
		let find = (index: string, query: string, mode?: 'wildcard') =>
			db
				.select({ id: docs.id })
				.from(indexView(docs, index))
				.where(fulltextMatch(docs.body, query, mode && { mode }))
				.orderBy(docs.id)
				.execute({ signal })
		expect(await find('substring', '%ear%', 'wildcard')).toEqual([
			{ id: 1n },
			{ id: 2n },
			{ id: 3n },
		])
		let completions = [{ id: 1n }, { id: 3n }, { id: 4n }]
		expect(await find('complete', 'sea')).toEqual(completions)
		expect(await find('complete', 'sea%')).toEqual(completions)
		expect(await find('complete', 'sea____')).toEqual(completions)
		expect(await find('complete', 'sea____', 'wildcard')).toEqual([{ id: 4n }])
		expect(await find('complete', 'sea%', 'wildcard')).toEqual([{ id: 3n }, { id: 4n }])
	} finally {
		await db.execute(sql`DROP TABLE IF EXISTS ${docs}`, { timeout: 5000 })
	}
})
