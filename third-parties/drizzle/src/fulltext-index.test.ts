import { expect, test } from 'vitest'
import {
	createIndex,
	createTable,
	fulltextIndex,
	getTableConfig,
	text,
	uint64,
	ydbTable,
} from './core.ts'
import { compile } from './dialect.ts'

test('full-text indexes preserve prefix order, physical names and analyzer settings', () => {
	let docs = ydbTable(
		'docs',
		{
			id: uint64().primaryKey(),
			tenant: uint64('tenant_id'),
			body: text('contents'),
			label: text(),
		},
		(t) => [
			fulltextIndex('by_body', { mode: 'plain', lowercase: false })
				.on(t.tenant, t.body)
				.cover(t.label),
			fulltextIndex('ranked', { stemming: 'russian' }).on(t.body),
		]
	)
	let { sql, params } = compile(createTable(docs))
	expect(params).toEqual([])
	expect(sql).toContain(
		'USING fulltext_plain ON (`tenant_id`, `contents`) COVER (`label`) WITH (tokenizer=standard, use_filter_lowercase=false)'
	)
	expect(compile(createIndex(docs, 'ranked')).sql).toContain(
		'USING fulltext_relevance ON (`contents`) WITH (tokenizer=standard, use_filter_lowercase=true, use_filter_snowball=true, language=russian)'
	)
	expect(getTableConfig(docs).indexes[1]!.kind).toMatchObject({
		mode: 'relevance',
		lowercase: true,
		stemming: 'russian',
	})
})

test('full-text index declarations reject incompatible keys and analyzer settings', () => {
	let fields = { id: uint64().primaryKey(), body: text() }
	expect(() => ydbTable('docs', fields, (t) => [fulltextIndex('ft').on(t.id, t.body)])).toThrow(
		/primary key/u
	)
	// @ts-expect-error JavaScript callers must also supply a text column.
	expect(() => ydbTable('docs', fields, (t) => [fulltextIndex('ft').on(t.id)])).toThrow(/Utf8/u)
	// @ts-expect-error Analyzer settings must be validated before generating DDL.
	expect(() => fulltextIndex('ft', { stemming: 'unknown' })).toThrow(/analyzer/u)
	// @ts-expect-error A plain index does not store relevance statistics.
	expect(() => fulltextIndex('ft', { mode: 'plain', ranking: 'bm25' })).toThrow(/ranking/u)
})
