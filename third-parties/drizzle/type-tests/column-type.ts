import type { YdbDatabase } from '@ydbjs/drizzle'
import { json, serial, text, uint64, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

type AccountId = bigint & { readonly brand: 'AccountId' }
type State = 'open' | 'closed'
interface Details {
	source: string
}
declare let db: YdbDatabase
declare let id: AccountId
export let accounts = ydbTable('accounts', {
	id: uint64().primaryKey().$type<AccountId>(),
	state: text().$type<State>().notNull().default('open'),
	details: json().$type<Details>(),
})
expectTypeOf<typeof accounts.$inferSelect>().toEqualTypeOf<{
	id: AccountId
	state: State
	details: Details | null
}>()
db.insert(accounts).values({ id, details: { source: 'import' } })
eq(accounts.id, id)
// @ts-expect-error A raw bigint is not an AccountId.
eq(accounts.id, 1n)
// @ts-expect-error Brands survive a primary key declaration.
db.insert(accounts).values({ id: 1n })
// @ts-expect-error Updates must match the declared JSON type.
db.update(accounts).set({ details: { source: 0 } })
// @ts-expect-error Literal defaults must use the narrowed type.
text().$type<State>().default('unknown')
let state = text().$type<State>()
// @ts-expect-error Runtime defaults must use the narrowed type.
state.$defaultFn(() => 'unknown')
// @ts-expect-error Serial columns retain automatic key generation.
serial().$type<number>().default(42)
