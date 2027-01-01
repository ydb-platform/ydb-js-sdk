import { identifier } from '@ydbjs/query'
import { Column, Name, Param, Placeholder, SQL, getColumnTable, getTableName } from 'drizzle-orm'
import { SearchTerm } from './fulltext.js'
import { YdbTable } from './table.js'
export { checkTable } from './table.js'

export function compile(query: SQL) {
	let bound = 0
	// YDB requires the same parameter name at every occurrence of a full-text query.
	let terms: Map<string, number> | undefined
	let duplicates: Set<number> | undefined
	let { sql, params } = query.toQuery({
		escapeName: (name) => identifier(name).toString(),
		escapeString() {
			// Drizzle would stringify typed YDB values as JSON in inline mode.
			throw new TypeError('Use bound parameters instead of inlineParams() for YDB values.')
		},
		escapeParam(index, value) {
			if (value instanceof SearchTerm) {
				let first = terms?.get(value.value)
				if (first !== undefined) {
					duplicates ??= new Set()
					duplicates.add(index)
					return '$p' + first
				}
				terms ??= new Map()
				terms.set(value.value, bound)
			}
			if (value instanceof Placeholder || value instanceof Param) {
				throw new TypeError('Bind Drizzle placeholders before executing a YDB query.')
			}
			// A bare NULL carries no parameter type for YDB to infer.
			return value === null ? 'null' : '$p' + bound++
		},
	})
	return {
		sql,
		params:
			bound === params.length
				? params
				: params.filter((p, i) => p !== null && !duplicates?.has(i)),
	}
}

// A projection alias is rendered as a bare identifier. In a predicate it could
// silently select a different physical column with the same name.
export function checkPredicate(condition: SQL, view?: YdbTable) {
	let keys = view?.[YdbTable.PrimaryKey]?.columns
	let key = keys?.length === 1 ? keys[0] : undefined
	let fulltext = false
	let filteredKey = false
	function visit(chunks: readonly unknown[]) {
		for (let part of chunks) {
			if (key) {
				if (part instanceof SearchTerm) fulltext = true
				if (
					(part instanceof Name && part.value === key.name) ||
					(part instanceof Column &&
						part.name === key.name &&
						getTableName(getColumnTable(part)) === getTableName(getColumnTable(key)))
				)
					filteredKey = true
			}
			if (part instanceof SQL.Aliased || (part instanceof Column && part.isAlias))
				throw new TypeError(
					'Use the original expression instead of a SELECT alias in a predicate'
				)
			if (part instanceof SQL) visit(part.queryChunks)
			else if (part instanceof Param && part.value instanceof SQL)
				visit(part.value.queryChunks)
			else if (Array.isArray(part)) visit(part)
		}
	}
	visit(condition.queryChunks)
	// KIKIMR-28605: a full-text index read can silently skip a single integer key predicate.
	if (
		fulltext &&
		filteredKey &&
		key &&
		['Uint32', 'Int32', 'Uint64', 'Int64', 'Serial', 'BigSerial'].includes(key.getSQLType())
	)
		throw new Error(
			'YDB may ignore filters on a single integer primary key in full-text search'
		)
}
