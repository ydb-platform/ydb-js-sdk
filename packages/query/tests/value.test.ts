import { expect, inject, test } from 'vitest'
import type { Value as WireValue } from '@ydbjs/api/value'
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query/client'
import { query } from '@ydbjs/query'
import { fromYdb, toJs } from '@ydbjs/value'
import { Null, NullType } from '@ydbjs/value/null'
import { Optional, OptionalType } from '@ydbjs/value/optional'
import { Int32Type } from '@ydbjs/value/primitive'

type WireRow = Record<string, WireValue>
type DateCollectionsRow = {
	dates: Date[]
	maps: Map<string, number>[]
	bytes: Uint8Array[]
	doubles: number[]
}

function createDriver() {
	return new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
}

test('server results retain optional presence, empty container schemas and UUID bits', async (tc) => {
	using driver = createDriver()
	await using client = new QueryClient(driver)
	let text = `SELECT
		CAST(NULL AS Int32) AS absent,
		Just(CAST(NULL AS Int32)) AS inner_absent,
		Just(Just(CAST(NULL AS Int32))) AS deepest_absent,
		ListCreate(Int32) AS empty_list,
		DictCreate(Utf8, Int32) AS empty_dict,
		AsList(Just(42), CAST(NULL AS Int32)) AS nullable_list,
		Uuid('00112233-4455-6677-8899-aabbccddeeff') AS uuid;`
	let result = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute<[WireRow]>(text, {}, { raw: true })
	)
	let set = result.resultSets[0]!
	let decoded = Object.fromEntries(
		set.columns.map((column) => {
			let wire = set.rows[0]![column.name]!
			let value = fromYdb(wire, column.type!)
			let expectedType = column.name === 'absent' ? new NullType().encode() : column.type
			expect(value.type.encode()).toEqual(expectedType)
			expect(value.encode()).toEqual(wire)
			return [column.name, value]
		})
	)
	expect(decoded.absent).toBeInstanceOf(Null)
	let inner = decoded.inner_absent as Optional<OptionalType>
	expect(inner.item).toBeInstanceOf(Optional)
	expect((inner.item as Optional<Int32Type>).item).toBeNull()
	let deepest = decoded.deepest_absent as Optional<OptionalType>
	expect((deepest.item as Optional<OptionalType>).item).toBeInstanceOf(Optional)
	expect(toJs(decoded.nullable_list!)).toEqual([42, null])
	expect(toJs(decoded.uuid!)).toBe('00112233-4455-6677-8899-aabbccddeeff')
	let native = await client.retrySession({ signal: tc.signal }, (session) =>
		session.execute(text)
	)
	expect(native.resultSets[0]!.rows).toEqual([
		{
			absent: null,
			inner_absent: null,
			deepest_absent: null,
			empty_list: [],
			empty_dict: new Map(),
			nullable_list: [42, null],
			uuid: '00112233-4455-6677-8899-aabbccddeeff',
		},
	])
})

test('tagged parameters preserve arrays of Date, maps, bytes and doubles by default', async (tc) => {
	using driver = createDriver()
	await using sql = query(driver)
	let dates = [new Date('2025-01-01T00:00:00Z')]
	let maps = [new Map([['a', 1]])]
	let bytes = [Uint8Array.of(1, 2, 3)]
	let doubles = new Float64Array([16777217, Math.PI])

	let result = await sql<
		[DateCollectionsRow]
	>`SELECT ${dates} AS dates, ${maps} AS maps, ${bytes} AS bytes, ${doubles} AS doubles`.signal(
		tc.signal
	)
	let row = result[0]![0]!

	expect(row.dates).toEqual(dates)
	expect(row.maps).toEqual(maps)
	expect(row.doubles).toEqual([...doubles])
	expect(row.bytes).toHaveLength(1)
	expect(row.bytes[0]).toBeInstanceOf(Uint8Array)
	expect([...row.bytes[0]!]).toEqual([...bytes[0]!])
})
