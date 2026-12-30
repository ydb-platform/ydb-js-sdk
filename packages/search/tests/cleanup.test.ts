import { test as base, expect } from 'vitest'

import { SearchCollection } from '@ydbjs/search'
import { Uint32Type, Utf8Type } from '@ydbjs/value/primitive'

import { type Database, db } from './search.fixtures.ts'

let test = base.extend<{ db: Database }>({ db })

test('deleting one page at a time commits independently and respects the prefix', async ({
	db: { sql, table },
	signal,
}) => {
	await using rows = new SearchCollection(sql, {
		table,
		primaryKey: ['tenant', 'part'],
		fields: { tenant: new Utf8Type(), part: new Uint32Type() },
	})

	await rows.create(signal)
	await rows.upsert(
		['a', 'b'].flatMap((tenant) => [0, 1, 2].map((part) => ({ tenant, part }))),
		signal
	)

	let filter = { tenant: 'a' }
	let page = { filter, limit: 2 }

	await expect(rows.deleteWhere({ filter, maxRows: 2 }, signal)).rejects.toThrow(/maxRows/)
	expect(await rows.count({ filter }, signal)).toBe(3n)

	expect(await rows.deletePage(page, signal)).toBe(2)
	await expect(rows.deletePage(page, AbortSignal.abort())).rejects.toMatchObject({
		name: 'AbortError',
	})
	expect(await rows.count({ filter }, signal)).toBe(1n)

	await sql.begin({ signal }, async () => {
		await expect(rows.deletePage(page, signal)).rejects.toThrow(/independent/i)
	})

	expect(await rows.deletePage(page, signal)).toBe(1)
	expect(await rows.deletePage(page, signal)).toBe(0)
	expect(await rows.count({ filter: { tenant: 'b' } }, signal)).toBe(3n)
})
