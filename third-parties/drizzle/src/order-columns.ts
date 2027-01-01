import { Column, Param, SQL, type SQLChunk, getColumnTable, sql } from 'drizzle-orm'

type Field = Column | SQL | SQL.Aliased

export function rewrite<T>(items: T[], map: (item: T) => T) {
	let changed: T[] | undefined
	for (let i = 0; i < items.length; i++) {
		let value = map(items[i]!)
		if (value !== items[i]) {
			changed ??= items.slice()
			changed[i] = value
		}
	}
	return changed ?? items
}

// Drizzle renders a Param containing SQL as the expression itself.
function walk(chunks: SQLChunk[], visit: (field: Field) => SQLChunk | void) {
	function resolve(chunk: SQLChunk): SQLChunk {
		if (chunk instanceof Column || chunk instanceof SQL.Aliased) return visit(chunk) ?? chunk
		if (chunk instanceof SQL) {
			let mapped = visit(chunk)
			if (mapped !== undefined) return mapped
			let parts = rewrite(chunk.queryChunks, resolve)
			return parts === chunk.queryChunks ? chunk : new SQL(parts)
		}
		if (chunk instanceof Param && chunk.value instanceof SQL) {
			let value = resolve(chunk.value)
			return value === chunk.value ? chunk : value
		}
		if (Array.isArray(chunk)) return rewrite(chunk, resolve)
		return chunk
	}
	return rewrite(chunks, resolve)
}

export function orderColumns(chunks: SQLChunk[], visit: (column: Column) => void) {
	walk(chunks, (field) => {
		if (field instanceof Column && !field.isAlias) visit(field)
	})
}

// YQL can bind even a qualified ORDER BY column to a projection with the same name.
export function resolveOrder(
	chunks: SQLChunk[],
	names: ReadonlyMap<Field, string> | undefined,
	aliases: ReadonlySet<string>
) {
	return walk(chunks, (field) => {
		if (field instanceof SQL.Aliased || (field instanceof Column && field.isAlias)) {
			let alias = field instanceof Column ? field.name : field.fieldAlias
			if (!names || !aliases.has(alias)) throw new Error(`Unknown ORDER BY alias "${alias}"`)
			return field
		}
		if (!names) return
		let name = names.get(field)
		if (name) return sql.identifier(name)
		if (!(field instanceof Column)) return
		for (let [source, alias] of names) {
			if (
				source instanceof Column &&
				source.name === field.name &&
				getColumnTable(source) === getColumnTable(field)
			)
				return sql.identifier(alias)
		}
		if (aliases.has(field.name))
			throw new Error(`ORDER BY column "${field.name}" is shadowed by a SELECT alias`)
		return undefined
	})
}
