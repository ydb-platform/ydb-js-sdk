import { Column } from 'drizzle-orm/column'
import { is } from 'drizzle-orm/entity'
import { type DriverValueDecoder, SQL } from 'drizzle-orm/sql/sql'
import { Subquery } from 'drizzle-orm/subquery'
import { Table, getTableName } from 'drizzle-orm/table'

export type YdbSelectedField = {
	path: string[]
	field: unknown
}

export type YdbSelectedFieldsOrdered = YdbSelectedField[]

// A remote executor can expose data on a class prototype. Object.prototype itself supplies no columns.
function hasRowField(row: Record<string, unknown>, key: string): boolean {
	if (!Object.hasOwn(Object.prototype, key)) return key in row
	for (
		let source: object | null = row;
		source && source !== Object.prototype;
		source = Object.getPrototypeOf(source)
	) {
		if (Object.hasOwn(source, key)) return true
	}
	return false
}

export function assignRowField(row: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(row, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		})
	} else {
		row[key] = value
	}
}

function getRowObjectValue(
	row: Record<string, unknown>,
	path: string[],
	field: unknown,
	columnIndex: number
): unknown {
	let pathKey = path[path.length - 1]

	if (is(field, Column)) {
		if (hasRowField(row, field.name)) {
			return row[field.name]
		}

		if (pathKey && hasRowField(row, pathKey)) {
			return row[pathKey]
		}
	} else if (is(field, SQL.Aliased)) {
		if (hasRowField(row, field.fieldAlias)) {
			return row[field.fieldAlias]
		}

		if (pathKey && hasRowField(row, pathKey)) {
			return row[pathKey]
		}
	} else if (pathKey && hasRowField(row, pathKey)) {
		return row[pathKey]
	}

	return Object.values(row)[columnIndex]
}

export function rowToArray(
	columns: YdbSelectedFieldsOrdered,
	row: unknown[] | Record<string, unknown>
): unknown[] {
	if (Array.isArray(row)) {
		return row
	}

	return columns.map(({ path, field }, columnIndex) =>
		getRowObjectValue(row, path, field, columnIndex)
	)
}

export function orderSelectedFields(
	fields: Record<string, unknown>,
	pathPrefix?: string[]
): YdbSelectedFieldsOrdered {
	return Object.entries(fields).reduce<YdbSelectedFieldsOrdered>((result, [name, field]) => {
		let path = pathPrefix ? [...pathPrefix, name] : [name]

		if (is(field, Column) || is(field, SQL) || is(field, SQL.Aliased) || is(field, Subquery)) {
			result.push({ path, field })
		} else if (is(field, Table)) {
			result.push(...orderSelectedFields((field as any)[(Table as any).Symbol.Columns], path))
		} else {
			result.push(...orderSelectedFields(field as Record<string, unknown>, path))
		}

		return result
	}, [])
}

export function getFieldDecoder(field: unknown): DriverValueDecoder<unknown, unknown> {
	if (is(field, Column)) return field
	if (is(field, Subquery)) field = field._.sql
	else if (!is(field, SQL)) field = (field as SQL.Aliased).sql
	// Drizzle stores mapWith() on SQL.decoder and omits that field from its declarations.
	return (field as { decoder: DriverValueDecoder<unknown, unknown> }).decoder
}

export function mapResultRow<TResult>(
	columns: YdbSelectedFieldsOrdered,
	row: unknown[] | Record<string, unknown>,
	joinsNotNullableMap?: Record<string, boolean>
): TResult {
	let nullifyMap: Record<string, string | false> = Object.create(null)
	let rowValues = rowToArray(columns, row)

	let result = columns.reduce<Record<string, any>>((current, { path, field }, columnIndex) => {
		let decoder = getFieldDecoder(field)

		let node = current
		for (let [pathChunkIndex, pathChunk] of path.entries()) {
			if (pathChunkIndex < path.length - 1) {
				if (!Object.hasOwn(node, pathChunk)) {
					assignRowField(node, pathChunk, {})
				}
				node = node[pathChunk]
			} else {
				let rawValue = rowValues[columnIndex]
				let value = rawValue === null ? null : decoder.mapFromDriverValue(rawValue)
				assignRowField(node, pathChunk, value)

				if (joinsNotNullableMap && is(field, Column) && path.length === 2) {
					let objectName = path[0]!
					if (!(objectName in nullifyMap)) {
						nullifyMap[objectName] =
							rawValue === null ? getTableName(field.table) : false
					} else if (
						typeof nullifyMap[objectName] === 'string' &&
						(rawValue !== null || nullifyMap[objectName] !== getTableName(field.table))
					) {
						nullifyMap[objectName] = false
					}
				}
			}
		}

		return current
	}, {})

	if (joinsNotNullableMap && Object.keys(nullifyMap).length > 0) {
		for (let [objectName, tableName] of Object.entries(nullifyMap)) {
			if (
				typeof tableName === 'string' &&
				(!Object.hasOwn(joinsNotNullableMap, tableName) || !joinsNotNullableMap[tableName])
			) {
				result[objectName] = null
			}
		}
	}

	return result as TResult
}
