import type { YdbDatabase } from '@ydbjs/drizzle'
import { bytes, int32, ydbTable } from '@ydbjs/drizzle/core'
import { eq } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
declare let data: Buffer
let blobs = ydbTable('blobs', {
	id: int32().primaryKey(),
	payload: bytes('blob', { mode: 'buffer' }).notNull(),
	raw: bytes({ mode: 'uint8array' }),
})
expectTypeOf<typeof blobs.$inferSelect>().toEqualTypeOf<{
	id: number
	payload: Buffer
	raw: Uint8Array | null
}>()
let rows = await db
	.insert(blobs)
	.values({ id: 1, payload: data })
	.returning({ value: blobs.payload })
expectTypeOf(rows).toEqualTypeOf<{ value: Buffer }[]>()
db.update(blobs).set({ raw: data }).where(eq(blobs.payload, data))
// @ts-expect-error Buffer mode requires Buffer parameters.
db.insert(blobs).values({ id: 1, payload: new Uint8Array(1) })
// @ts-expect-error bytes() does not encode text implicitly.
bytes({ mode: 'string' })
