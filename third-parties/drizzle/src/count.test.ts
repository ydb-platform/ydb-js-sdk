import { eq } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { int32, ydbTable } from './core.ts'
import { YdbCount } from './count.ts'
import type { Session } from './session.ts'

let items = ydbTable('items', { id: int32().primaryKey() })

test('$count rejects lossy Uint64 conversions and forwards cancellation options', async ({
	signal,
}) => {
	let all = vi.fn<Session['all']>().mockResolvedValue([[9007199254740993n]])
	let query = new YdbCount({ all }, items, eq(items.id, 3))
	expect(query.toSQL().params).toHaveLength(1)
	expect(all).not.toHaveBeenCalled()
	await expect(query.execute({ signal })).rejects.toThrow(/safe integer/u)
	expect(all).toHaveBeenCalledWith(expect.anything(), { signal })
})

test('$count refuses a projection alias as a filter column', () => {
	let all = vi.fn<Session['all']>()
	expect(() => new YdbCount({ all }, items, eq(items.id.as('other'), 2))).toThrow(/alias/u)
	expect(all).not.toHaveBeenCalled()
})

test('invalid inputs never start a count query', () => {
	let all = vi.fn<Session['all']>()
	// @ts-expect-error Raw table names are not valid sources.
	expect(() => new YdbCount({ all }, 'items')).toThrow(/table/u)
	// @ts-expect-error A JavaScript caller may provide a string condition.
	expect(() => new YdbCount({ all }, items, 'id = 1')).toThrow(/SQL condition/u)
	expect(all).not.toHaveBeenCalled()
})
