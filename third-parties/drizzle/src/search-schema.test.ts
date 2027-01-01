import { OptionalType } from '@ydbjs/value/optional'
import { Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, test } from 'vitest'
import {
	alias,
	fulltextIndex,
	index,
	primaryKey,
	text,
	timestamp,
	uint64,
	uuid,
	vector,
	vectorIndex,
	ydbTable,
} from './core.ts'
import { searchDefinition } from './search-schema.ts'

test('derive the ordered key, physical names and compatible indexes once from a Drizzle table', () => {
	let table = ydbTable(
		'docs',
		{
			id: uint64('doc_id').notNull(),
			team: text('team_id').notNull(),
			title: text('headline'),
			content: text('body').notNull(),
			time: timestamp(),
			embedding: vector('emb', { dimensions: 2, type: 'float' }).notNull(),
		},
		(t) => [
			primaryKey({ columns: [t.team, t.id] }),
			index('recent').on(t.time),
			fulltextIndex('plain', { mode: 'plain' }).on(t.title),
			fulltextIndex('by_body', { stemming: 'russian' }).on(t.team, t.content),
			vectorIndex('nearby', { distance: 'cosine', clusters: 2, levels: 1 }).on(
				t.team,
				t.embedding
			),
		]
	)
	let layout = searchDefinition(table)
	expect(layout.table).toBe('docs')
	expect(layout.primaryKey).toEqual(['team', 'id'])
	expect(layout.columns).toEqual({
		id: 'doc_id',
		team: 'team_id',
		title: 'headline',
		content: 'body',
		embedding: 'emb',
	})
	expect(layout.fields.id).toBeInstanceOf(Uint64Type)
	expect(layout.fields.team).toBeInstanceOf(Utf8Type)
	expect(layout.fields.title).toBeInstanceOf(OptionalType)
	expect(layout.fields.embedding).toEqual({ vector: Float32Vector, dimensions: 2 })
	expect(layout.indexes).toEqual({
		by_body: {
			kind: 'fulltext',
			prefix: ['team'],
			field: 'content',
			stemming: 'russian',
			lowercase: true,
			tokenizer: 'standard',
		},
		nearby: {
			kind: 'vector',
			field: 'embedding',
			prefix: ['team'],
			distance: 'cosine',
			clusters: 2,
			levels: 1,
		},
	})
})
test('unrepresentable keys and prefix columns cannot silently change search scope', () => {
	let data = ydbTable('data', { id: uint64().primaryKey(), name: text() })
	expect(() => searchDefinition(data)).toThrow(/index/u)
	expect(() => searchDefinition(alias(data, 'other'))).toThrow(/alias/u)
	expect(() => searchDefinition(ydbTable('unknown', { n: text() }))).toThrow(/primary key/u)
	expect(() => searchDefinition(ydbTable('ids', { id: uuid().primaryKey() }))).toThrow(
		/non-null/u
	)
	let bad = ydbTable(
		'bad',
		{ id: uint64().primaryKey(), owner: uint64({ mode: 'string' }).notNull(), name: text() },
		(t) => [fulltextIndex('staff').on(t.owner, t.name)]
	)
	expect(() => searchDefinition(bad)).toThrow(/owner/u)
})

test('skip unsupported indexes while keeping usable non-prefixed BM25 indexes', () => {
	let docs = ydbTable('docs', { id: text().primaryKey(), body: text().notNull() }, (t) => [
		fulltextIndex('by_term', { ngram: { minLength: 2, maxLength: 4 } }).on(t.body),
		fulltextIndex('ranked').on(t.body),
	])
	let layout = searchDefinition(docs)
	expect(layout.primaryKey).toEqual(['id'])
	expect(layout.indexes).toEqual({
		ranked: { field: 'body', kind: 'fulltext', tokenizer: 'standard', lowercase: true },
	})
})
