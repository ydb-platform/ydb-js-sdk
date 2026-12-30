import { identifier } from '@ydbjs/query'
import { Param, Placeholder, type SQL, isTableAlias } from 'drizzle-orm'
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
