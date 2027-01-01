import { EmptyFilter, SQL, and, not, relationsFilterToSQL, sql } from 'drizzle-orm'
import type {
	AnyRelation,
	AnyTableFilter,
	TableRelationalConfig,
	TablesRelationalConfig,
} from 'drizzle-orm/relations'
import { checkPredicate } from './dialect.js'
import { joinAlias, joinKeys, keyColumns, parentKeys } from './relations-keys.js'
import { type YdbTable, checkTable } from './table.js'

export function record(value: unknown, key: string): asserts value is Record<string, unknown> {
	if (Object.prototype.toString.call(value) !== '[object Object]' || value instanceof SQL) {
		throw new TypeError(`Expected an object for "${key}" in a relational query`)
	}
}

interface Scope {
	schema: TablesRelationalConfig
	current: TableRelationalConfig
	source: SQL
	nextAlias: number
}

// Drizzle interprets objects as operator maps. An Instant or Date has no enumerable
// operators, so shorthand equality would silently remove the predicate.
function lower(filter: unknown, scope?: Scope, field = false): unknown {
	if (filter === EmptyFilter || (field && typeof filter !== 'object')) return filter
	record(filter, field ? 'where (use { eq: value } for object values)' : 'where')
	let values: Record<string, unknown> = Object.create(null)
	let conditions: SQL[] = []
	for (let [key, value] of Object.entries(filter)) {
		if (value === EmptyFilter) continue
		if (key === 'AND' || key === 'OR') {
			if (!Array.isArray(value)) throw new TypeError(`Expected an array for ${key}`)
			values[key] = value.map((child) => lower(child, scope, field))
		} else if (key === 'NOT') {
			values[key] = lower(value, scope, field)
		} else if (field || key === 'RAW') {
			values[key] = value
		} else if (scope && Object.hasOwn(scope.current.relations, key)) {
			let condition = existence(scope, scope.current.relations[key]!, value)
			if (condition) conditions.push(condition)
		} else {
			values[key] = lower(value, scope, true)
		}
	}
	return conditions.length ? { AND: [values, { RAW: and(...conditions) }] } : values
}

export function predicate(table: YdbTable, filter: unknown, scope?: Scope): SQL | undefined {
	if (filter === undefined || filter === EmptyFilter) return undefined
	let chunks = relationsFilterToSQL(table, lower(filter, scope) as AnyTableFilter).sql
	if (!chunks) return undefined
	let condition = new SQL(chunks)
	checkPredicate(condition)
	return condition
}

function existence(scope: Scope, relation: AnyRelation, input: unknown): SQL | undefined {
	let { schema, source } = scope
	let current = schema[relation.targetTableName]
	if (!current) throw new Error(`Missing table "${relation.targetTableName}" in relations`)
	let table = current.table
	checkTable(table)
	let target = sql` FROM ${table}`
	let keys = parentKeys(table, relation, target)
	let nested
	if (typeof input !== 'boolean') {
		if (input === undefined) throw new TypeError('Use EmptyFilter to skip a relation filter')
		nested = predicate(table, input, { schema, current, source: target, nextAlias: 0 })
		// In RQB v2 an empty nested filter is skipped. Only true requires a match.
		if (!nested) return undefined
	}
	let parent = scope.current.table
	checkTable(parent)
	let condition = predicate(relation.isFilterReversed ? parent : table, relation.where)
	let where = and(nested, relation.isFilterReversed ? undefined : condition)
	if (where) target.append(sql` WHERE ${where}`)

	// A distinct set of matching keys preserves the parent row count for pagination.
	// An equijoin never matches a NULL key, so its first key is an existence marker.
	let name = joinAlias(parent, 'f' + scope.nextAlias++)
	let names = keys.map((_, i) => 'k' + i)
	let fields = keys.map((key, i) => sql`${key} AS ${sql.identifier(names[i]!)}`)
	let on = joinKeys(keyColumns(relation.sourceColumns), names, name)
	source.append(
		sql` LEFT JOIN (SELECT DISTINCT ${sql.join(fields, sql`, `)}${target}) AS ${sql.identifier(name)} ON ${on}`
	)
	let present = sql`${sql.identifier(name)}.k0 IS NOT NULL`
	if (relation.isFilterReversed && condition)
		present = sql`COALESCE(${and(present, condition)}, false)`
	return input === false ? not(present) : present
}
