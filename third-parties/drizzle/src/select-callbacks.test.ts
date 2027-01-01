import { Int32 } from '@ydbjs/value/primitive'
import { count, eq } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'

import { int32, ydbTable } from './core.ts'
import { select } from './select.ts'
import type { Session } from './session.ts'

let users = ydbTable('users', { id: int32().primaryKey() })
let orders = ydbTable('orders', { id: int32().primaryKey(), owner: int32('user_id').notNull() })
let session = { all: vi.fn<Session['all']>() }

test('nested selections use source columns in join conditions and filters', () => {
	let sub = select(session)
		.from(orders)
		.where(({ id }) => eq(id, 3))
		.as('recent')
	let query = select(session, { user: users, order: { owner: sub.owner.as('id') } })
		.from(users)
		.leftJoin(sub, ({ user, order }) => eq(user.id, order.owner))
		.where(({ order }) => eq(order.owner, 7))
	let { sql, params } = query.toSQL()
	expect(sql).toContain('ON `users`.`id` = `recent`.`owner` WHERE `recent`.`owner` = $p1')
	expect(params).toEqual([new Int32(3), new Int32(7)])
})

test('an unaliased aggregate can be used as the projected sort key', () => {
	let query = select(session, { owner: orders.owner, total: count() })
		.from(orders)
		.groupBy(({ owner }) => [owner])
		.orderBy(({ total }) => total)
	expect(query.toSQL().sql).toContain('GROUP BY `orders`.`user_id` ORDER BY `c1`')
})

test('malformed callback results fail before an incomplete query can run', () => {
	let from = () => select(session).from(users)
	// @ts-expect-error JavaScript callers can supply a plain value instead of a predicate.
	expect(() => from().where(() => true)).toThrow(/where/u)
	// @ts-expect-error HAVING expects a SQL expression.
	expect(() => from().having(() => false)).toThrow(/having/u)
	expect(() => from().innerJoin(orders, () => undefined)).toThrow(/JOIN/u)
	// @ts-expect-error Arbitrary strings cannot be interpolated as fields.
	expect(() => from().groupBy(() => ['id'])).toThrow(/groupBy/u)
	// @ts-expect-error A callback cannot be mixed with positional sort expressions.
	expect(() => from().orderBy(() => users.id, users.id)).toThrow(/single selection callback/u)
	expect(session.all).not.toHaveBeenCalled()
})
