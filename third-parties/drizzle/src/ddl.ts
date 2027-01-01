import { type SQL, sql } from 'drizzle-orm'
import type { YdbColumn } from './columns.js'
import { defaultLiteral } from './default-literal.js'
import type { YdbIndex } from './indexes.js'
import { type YdbTable, checkTable, getTableConfig } from './table.js'

function names(columns: readonly YdbColumn[]) {
	return sql.join(
		columns.map((field) => sql.identifier(field.name)),
		sql`, `
	)
}

function indexDefinition({ name, kind, columns, covering }: YdbIndex) {
	let result = sql`INDEX ${sql.identifier(name)} GLOBAL `
	let settings: string[] = []
	if (typeof kind !== 'object') {
		result.append(
			kind === 'unique' ? sql`UNIQUE SYNC` : kind === 'async' ? sql`ASYNC` : sql`SYNC`
		)
	} else if ('mode' in kind) {
		result.append(
			kind.mode === 'plain' ? sql`USING fulltext_plain` : sql`USING fulltext_relevance`
		)
		settings.push('tokenizer=standard', 'use_filter_lowercase=' + kind.lowercase)
		if (kind.stemming) settings.push('use_filter_snowball=true', 'language=' + kind.stemming)
		if (kind.ngram) {
			settings.push(
				kind.ngram.edge ? 'use_filter_edge_ngram=true' : 'use_filter_ngram=true',
				'filter_ngram_min_length=' + kind.ngram.minLength,
				'filter_ngram_max_length=' + kind.ngram.maxLength
			)
		}
	} else {
		result.append(sql`USING vector_kmeans_tree`)
		let { type, dimensions } = columns.at(-1)!.vector!
		settings.push(
			kind.distance ? 'distance=' + kind.distance : 'similarity=' + kind.similarity,
			`vector_type="${type}"`,
			'vector_dimension=' + dimensions,
			'clusters=' + kind.clusters,
			'levels=' + kind.levels
		)
	}
	result.append(sql` ON (${names(columns)})`)
	if (covering.length) result.append(sql` COVER (${names(covering)})`)
	if (settings.length) result.append(sql.raw(` WITH (${settings.join(', ')})`))
	return result
}

/** Build one declared index independently, including on an already populated table. */
export function createIndex(table: YdbTable, name: string): SQL {
	checkTable(table)
	let idx = getTableConfig(table).indexes.find((entry) => entry.name === name)
	if (!idx) throw new Error(`No index "${name}" declared on this table`)
	return sql`ALTER TABLE ${table} ADD ${indexDefinition(idx)}`
}

/** Render one CREATE TABLE. With indexes disabled, apply each createIndex() separately. */
export function createTable(table: YdbTable, options: { indexes?: boolean } = {}): SQL {
	checkTable(table)
	let { columns, primaryKeys, indexes } = getTableConfig(table)
	let key = primaryKeys[0]
	if (!key) throw new Error('CREATE TABLE requires a primary key')
	let definitions = columns.map((field) => {
		let clause = sql`${sql.identifier(field.name)} ${sql.raw(field.getSQLType())}`
		if (field.notNull) clause.append(sql` NOT NULL`)
		if (field.default !== undefined)
			clause.append(sql` DEFAULT ${sql.raw(defaultLiteral(field))}`)
		return clause
	})
	definitions.push(sql`PRIMARY KEY (${names(key.columns)})`)
	if (options.indexes !== false) {
		for (let idx of indexes) {
			// Inline vector indexes can have no searchable cluster tree even after successful writes.
			if (typeof idx.kind === 'object' && 'clusters' in idx.kind)
				throw new Error(
					'Use createTable(table, { indexes: false }) and createIndex() for each index to build the vector search tree.'
				)
			definitions.push(indexDefinition(idx))
		}
	}
	return sql`CREATE TABLE ${table} (${sql.join(definitions, sql`, `)})`
}
