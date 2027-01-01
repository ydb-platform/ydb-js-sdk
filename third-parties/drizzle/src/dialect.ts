import { identifier } from '@ydbjs/query'
import { Column, Param, Placeholder, SQL, isTableAlias } from 'drizzle-orm'
import { YdbTable } from './core.js'

export function compile(query: SQL) {
	let bound = 0
	let { sql, params } = query.toQuery({
		escapeName: (name) => identifier(name).toString(),
		escapeString() {
			// Drizzle would stringify typed YDB values as JSON in inline mode.
			throw new TypeError('Use bound parameters instead of inlineParams() for YDB values.')
		},
		escapeParam(_, value) {
			if (value instanceof Placeholder || value instanceof Param) {
				throw new TypeError('Bind Drizzle placeholders before executing a YDB query.')
			}
			// A bare NULL carries no parameter type for YDB to infer.
			return value === null ? 'null' : '$p' + bound++
		},
	})
	return { sql, params: bound === params.length ? params : params.filter((p) => p !== null) }
}

export function checkTable(table: YdbTable) {
	if (!(table instanceof YdbTable) || isTableAlias(table)) {
		throw new TypeError('Expected a YDB table without an alias')
	}
}

// A projection alias is rendered as a bare identifier. In a predicate it could
// silently select a different physical column with the same name.
export function checkPredicate(condition: SQL) {
	function visit(chunks: readonly unknown[]) {
		for (let part of chunks) {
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
}
