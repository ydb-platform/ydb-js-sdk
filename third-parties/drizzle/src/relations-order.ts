import {
	SQL,
	type SQLChunk,
	and,
	getOrderByOperators,
	getTableColumns,
	parseRelationsOrderValue,
	relationsOrderToSQL,
	sql,
} from 'drizzle-orm'
import type {
	AnyRelation,
	AnyRelationsOrder,
	Extras,
	OrderBy,
	RelationsBuilderColumnBase,
	TableRelationalConfig,
	TablesRelationalConfig,
} from 'drizzle-orm/relations'
import { YdbColumn } from './columns.js'
import { predicate } from './relations-filters.js'
import { joinAlias, keyColumns } from './relations-keys.js'
import { type YdbTable, checkTable } from './table.js'

function refs(alias: SQLChunk, keys: RelationsBuilderColumnBase[]) {
	return keyColumns(keys).map((column) => sql`${alias}.${sql.identifier(column.name)}`)
}

function equality(left: SQL[], right: SQL[]) {
	if (!left.length || left.length !== right.length)
		throw new Error('Invalid relation keys in orderBy')
	return sql.join(
		left.map((key, i) => sql`${key} = ${right[i]}`),
		sql` AND `
	)
}

// Group each path separately so unrelated many-side joins never multiply the rows being counted.
function orderJoin(table: YdbTable, path: AnyRelation[], alias: SQLChunk, metrics: SQL[]) {
	let from = sql.empty()
	let keys: SQL[] = []
	function join(source: SQLChunk, name: string, right: SQL[], left?: SQL[]) {
		let ref = sql`${source} AS ${sql.identifier(name)}`
		if (left) from.append(sql` INNER JOIN ${ref} ON ${equality(left, right)}`)
		else {
			from.append(sql`FROM ${ref}`)
			keys = right
		}
	}
	for (let [i, edge] of path.entries()) {
		let target = edge.targetTable
		checkTable(target)
		let left = i ? refs(sql.identifier('t' + (i - 1)), edge.sourceColumns) : undefined
		if (edge.through) {
			checkTable(edge.throughTable)
			let bridge = sql.identifier('b' + i)
			join(edge.throughTable, 'b' + i, refs(bridge, edge.through.source), left)
			left = refs(bridge, edge.through.target)
		}
		let next = path[i + 1]
		let where = and(
			edge.isFilterReversed ? undefined : predicate(target, edge.where),
			next?.isFilterReversed ? predicate(target, next.where) : undefined
		)
		let source = where ? sql`(SELECT * FROM ${target} WHERE ${where})` : target
		join(source, 't' + i, refs(sql.identifier('t' + i), edge.targetColumns), left)
	}
	let names = keys.map((_, i) => sql.identifier('k' + i))
	let fields = keys.map((key, i) => sql`${key} AS ${names[i]}`)
	let on = equality(
		refs(table, path[0]!.sourceColumns),
		names.map((name) => sql`${alias}.${name}`)
	)
	return sql` LEFT JOIN (SELECT ${sql.join([...fields, ...metrics], sql`, `)} ${from} GROUP BY ${sql.join(keys, sql`, `)}) AS ${alias} ON ${on}`
}

export function relationOrder(
	schema: TablesRelationalConfig,
	current: TableRelationalConfig,
	table: YdbTable,
	config: OrderBy | undefined,
	extras?: Extras
) {
	if (config === undefined) return { source: table }
	if (typeof config === 'function') {
		let order = config(table, getOrderByOperators())
		if (order === undefined) return { source: table }
		for (let field of Array.isArray(order) ? order : [order]) {
			if (!(field instanceof YdbColumn || field instanceof SQL))
				throw new TypeError('Expected columns or SQL from orderBy()')
		}
		return { source: table, order: relationsOrderToSQL(table, () => order) }
	}
	if (Object.values(config).every((v) => v === 'asc' || v === 'desc' || v === undefined))
		return { source: table, order: relationsOrderToSQL(table, config) }

	let ordering: SQL[] = []
	let joins = sql.empty()
	let computed: SQL[] = []
	// YQL resolves even qualified ORDER BY references against projection aliases first.
	let occupied = new Set([...Object.keys(current.relations), ...Object.keys(extras ?? {})])
	for (let [key, field] of Object.entries(getTableColumns(table))) {
		occupied.add(key)
		occupied.add(field.name)
	}
	let index = 0

	function walk(
		entry: TableRelationalConfig,
		values: AnyRelationsOrder | string,
		path: AnyRelation[]
	) {
		let target = entry.table
		checkTable(target)
		let columns = getTableColumns(target)
		let alias = sql.identifier(joinAlias(table, 'o' + index++))
		let metrics: SQL[] = []
		let many = path.some((edge) => edge.relationType === 'many')
		let root = path[0]
		let condition = root?.isFilterReversed ? predicate(table, root.where) : undefined
		function add(column: YdbColumn | undefined, value: unknown, key: string) {
			let { direction, aggregate } = parseRelationsOrderValue(value, key)
			if (!column && (aggregate !== 'count' || path.at(-1)?.relationType !== 'many'))
				throw new Error(`Expected a count order for a many relation "${key}"`)
			if (many !== !!aggregate) throw new Error(`Invalid aggregate in orderBy for "${key}"`)
			let dir = sql.raw(direction)
			if (!path.length) {
				ordering.push(sql`${column} ${dir}`)
				return
			}
			let input = column
				? sql`${sql.identifier('t' + (path.length - 1))}.${sql.identifier(column.name)}`
				: sql`*`
			// A single arbitrary row may contain NULL. SOME(column) would skip that row.
			let aggregateSQL =
				!aggregate || aggregate === 'first'
					? sql`SOME(AsTuple(${input})).0`
					: sql`${sql.raw(aggregate)}(${input})`
			let name = sql.identifier('v' + metrics.length)
			metrics.push(sql`${aggregateSQL} AS ${name}`)
			let result = sql`${alias}.${name}`
			if (condition) result = sql`IF(${condition}, ${result}, NULL)`
			if (aggregate === 'count') result = sql`COALESCE(${result}, 0ul)`
			let hidden = '__order' + computed.length
			while (occupied.has(hidden)) hidden += '_'
			let ref = sql.identifier(hidden)
			computed.push(sql`${result} AS ${ref}`)
			ordering.push(sql`${table}.${ref} ${dir}`)
		}
		if (typeof values === 'string') {
			add(undefined, values, path.at(-1)!.fieldName)
		} else {
			for (let [key, value] of Object.entries(values)) {
				if (value === undefined) continue
				if (Object.hasOwn(columns, key)) {
					add(columns[key], value, key)
					continue
				}
				if (!Object.hasOwn(entry.relations, key))
					throw new Error(`Unknown relational order field "${key}"`)
				let edge = entry.relations[key]!
				let child = schema[edge.targetTableName]
				if (!child) throw new Error(`Missing table "${edge.targetTableName}" in relations`)
				if (
					typeof value !== 'string' &&
					Object.prototype.toString.call(value) !== '[object Object]'
				)
					throw new TypeError(`Invalid relation order for "${key}"`)
				let start = ordering.length
				walk(child, value, [...path, edge])
				if (start === ordering.length) throw new Error(`Empty relation order for "${key}"`)
			}
		}
		if (metrics.length) joins.append(orderJoin(table, path, alias, metrics))
	}
	walk(current, config, [])
	let source = !computed.length
		? table
		: sql`(SELECT ${table}.*, ${sql.join(computed, sql`, `)} FROM ${table}${joins}) AS ${table}`
	return { source, order: ordering.length ? [sql.join(ordering, sql`, `)] : undefined }
}
