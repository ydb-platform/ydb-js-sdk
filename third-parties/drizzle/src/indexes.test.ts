import { expect, test } from 'vitest'
import {
	createIndex,
	createTable,
	getTableConfig,
	index,
	primaryKey,
	text,
	uint64,
	uniqueIndex,
	vector,
	vectorIndex,
	ydbTable,
} from './core.ts'
import { compile } from './dialect.ts'

test('indexes preserve physical names, cover columns and composite key order', () => {
	let table = ydbTable(
		'people',
		{
			id: uint64().notNull(),
			tenantId: uint64('tenant_id').notNull(),
			email: text('work_email'),
			nick: text(),
		},
		(t) => [
			index('by`nick', { mode: 'async' }).on(t.nick).cover(t.email),
			primaryKey({ columns: [t.tenantId, t.id] }),
			uniqueIndex('identity').on(t.tenantId, t.email),
		]
	)
	expect(getTableConfig(table).indexes.map((i) => i.name)).toEqual(['by`nick', 'identity'])
	let ddl = compile(createTable(table))
	expect(ddl.params).toEqual([])
	expect(ddl.sql).toContain('PRIMARY KEY (`tenant_id`, `id`)')
	expect(ddl.sql).toContain('INDEX `by``nick` GLOBAL ASYNC ON (`nick`) COVER (`work_email`)')
	expect(ddl.sql).toContain('INDEX `identity` GLOBAL UNIQUE SYNC ON (`tenant_id`, `work_email`)')
	expect(() => createIndex(table, 'unknown')).toThrow(/No index/u)
})

test('index declarations reject ambiguous names and invalid columns', () => {
	let columns = { id: uint64().primaryKey(), name: text() }
	let other = ydbTable('other', columns)
	expect(() =>
		ydbTable('items', columns, (t) => [index('x').on(t.name), index('x').on(t.name)])
	).toThrow(/Duplicate index/u)
	expect(() =>
		ydbTable('items', columns, (t) => [index('x').on(t.name).cover(other.name)])
	).toThrow(/must reference/u)
	expect(() => ydbTable('items', columns, (t) => [index('x').on(t.name, t.name)])).toThrow(
		/Duplicate/u
	)
	expect(() =>
		vectorIndex('x', { levels: 1, clusters: 2, distance: 'cosine' }).on(other.name)
	).toThrow(/vector column/u)
	expect(() => vectorIndex('x', { levels: 1, clusters: 2, distance: 'invalid' })).toThrow(
		/distance/u
	)
})

test('vector storage uses the SDK binary format and enforces the declared dimension', () => {
	let fields = ydbTable('vectors', {
		a: vector({ type: 'float', dimensions: 2 }),
		b: vector({ type: 'int8', dimensions: 2 }),
		c: vector({ type: 'uint8', dimensions: 2 }),
		d: vector({ type: 'bit', dimensions: 2 }),
	})
	for (let [field, input] of [
		[fields.a, new Float32Array([0.75, -1.25])],
		[fields.b, new Int8Array([-128, 127])],
		[fields.c, new Uint8Array([0, 255])],
		[fields.d, new Uint8Array([0, 1])],
	] as const) {
		let bytes = field.mapToDriverValue(input).value
		expect(field.mapFromDriverValue(bytes)).toEqual(input)
		expect(() => field.mapToDriverValue(input.subarray(0, 1))).toThrow(/coordinates/u)
	}
})
