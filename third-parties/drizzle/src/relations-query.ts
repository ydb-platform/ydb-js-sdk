import { Uint64 } from '@ydbjs/value/primitive'
import {
	EmptyFilter,
	One,
	SQL,
	aliasedTableColumn,
	and,
	getOriginalColumnFromAlias,
	getTableColumns,
	getTableName,
	isNoop,
	isSQLWrapper,
	relationExtrasToSQL,
	relationsFilterToSQL,
	relationsOrderToSQL,
	sql,
} from 'drizzle-orm'
import type {
	AnyRelation,
	AnyTableFilter,
	BuildRelationalQueryResult,
	Extras,
	OrderBy,
	RelationsBuilderColumnBase,
	TableRelationalConfig,
	TablesRelationalConfig,
} from 'drizzle-orm/relations'
import { orderColumns } from './order-columns.js'
import { bindQuery } from './select.js'
import { YdbColumn } from './columns.js'
import { checkPredicate } from './dialect.js'
import { type YdbTable, checkTable } from './table.js'

interface Options {
	columns?: Record<string, boolean | undefined>
	extras?: Extras
	where?: AnyTableFilter | typeof EmptyFilter
	orderBy?: OrderBy
	with?: Record<string, Options | boolean | undefined>
	limit?: number
	offset?: number
}

function record(value: unknown, key: string): asserts value is Record<string, unknown> {
	if (Object.prototype.toString.call(value) !== '[object Object]' || value instanceof SQL) {
		throw new TypeError(`Expected an object for "${key}" in a relational query`)
	}
}

function options(config: unknown, one: boolean) {
	record(config, 'config')
	for (let key of Object.keys(config)) {
		if (!['where', 'columns', 'extras', 'orderBy', 'with', 'limit', 'offset'].includes(key)) {
			throw new Error(`Unsupported YDB relational query option "${key}"`)
		}
	}
	let result = config as Options
	if (one && result.limit !== undefined)
		throw new Error('A single row query cannot specify limit')
	for (let key of ['offset', 'limit'] as const) {
		let value = result[key]
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
			throw new RangeError(`${key} must be a non-negative safe integer`)
		}
	}
	if (result.columns !== undefined) record(result.columns, 'columns')
	if (result.extras !== undefined) record(result.extras, 'extras')
	if (result.with !== undefined) record(result.with, 'with')
	if (result.orderBy !== undefined && typeof result.orderBy !== 'function')
		record(result.orderBy, 'orderBy')
	return result
}

function selection(columns: Record<string, YdbColumn>, fields: Options['columns']) {
	let keys = Object.keys(columns)
	if (fields === undefined) return keys
	let include: string[] = []
	let exclude = false
	for (let [name, value] of Object.entries(fields)) {
		if (!Object.hasOwn(columns, name)) throw new Error(`Unknown column "${name}"`)
		if (value === true) include.push(name)
		else if (value === false) exclude = true
		else if (value !== undefined) throw new TypeError('Expected boolean values in columns')
	}
	return include.length || !exclude ? include : keys.filter((key) => fields[key] !== false)
}

// Drizzle reads objects as operator maps. An Instant or Date has no enumerable
// operators, so shorthand equality would silently remove the predicate.
function checkFilter(filter: unknown, field = false) {
	if (filter === EmptyFilter) return
	if (field && typeof filter !== 'object') return
	record(filter, field ? 'where (use { eq: value } for object values)' : 'where')
	for (let [key, value] of Object.entries(filter)) {
		if (value === EmptyFilter) continue
		if (key === 'AND' || key === 'OR') {
			if (!Array.isArray(value)) throw new TypeError(`Expected an array for ${key}`)
			for (let child of value) checkFilter(child, field)
		} else if (key === 'NOT') {
			checkFilter(value, field)
		} else if (!field && key !== 'RAW') {
			checkFilter(value, true)
		}
	}
}

function predicate(table: YdbTable, filter: Options['where']) {
	if (filter === undefined || filter === EmptyFilter) return undefined
	checkFilter(filter)
	// Passing only the table excludes correlated filters, which YQL cannot resolve.
	let chunks = relationsFilterToSQL(table, filter).sql
	if (!chunks) return undefined
	let condition = new SQL(chunks)
	checkPredicate(condition)
	return condition
}

function extraFields(table: YdbTable, extras: Extras) {
	let fields: Extras = Object.create(null)
	for (let [key, input] of Object.entries(extras)) {
		let field = typeof input === 'function' ? input(table, { sql }) : input
		if (field === undefined) continue
		if (!isSQLWrapper(field)) throw new TypeError(`Expected SQL in extras."${key}"`)
		if (field instanceof YdbColumn) {
			// Column.getSQL() loses the decoder and renders an alias as a bare identifier.
			let column = field
			while (column.isAlias) column = getOriginalColumnFromAlias(column)
			fields[key] = sql`${column}`.mapWith(column)
		} else {
			fields[key] = field
		}
	}
	return relationExtrasToSQL(table, fields)
}

function keyColumns(columns: RelationsBuilderColumnBase[]) {
	return columns.map(({ _: { column } }) => {
		if (!(column instanceof YdbColumn)) throw new TypeError('Expected a YDB relation key')
		return column
	})
}

function joinAlias(table: YdbTable, name: string) {
	return getTableName(table) === name ? name + '_' : name
}

function joinKeys(keys: (YdbColumn | SQL)[], target: string[], alias: string) {
	return sql.join(
		keys.map(
			(field, i) => sql`${field} = ${sql.identifier(alias)}.${sql.identifier(target[i]!)}`
		),
		sql` AND `
	)
}

interface Edge {
	key: string
	relation: AnyRelation
	child: TableRelationalConfig
	config: Options
	source: YdbColumn[]
	target: YdbColumn[]
}

function children(
	schema: TablesRelationalConfig,
	current: TableRelationalConfig,
	entries: Options['with']
) {
	let result: Edge[] = []
	for (let [key, config] of Object.entries(entries ?? {})) {
		if (!Object.hasOwn(current.relations, key))
			throw new Error(`Unknown relation "${current.name}.${key}"`)
		if (config === undefined || config === false) continue
		let relation = current.relations[key]!
		let child = schema[relation.targetTableName]
		if (!child) throw new Error(`Missing table "${relation.targetTableName}" in relations`)
		result.push({
			key,
			relation,
			child,
			config: config === true ? {} : config,
			source: keyColumns(relation.sourceColumns),
			target: keyColumns(relation.targetColumns),
		})
	}
	return result
}

interface Parent {
	rows: SQL
	edge: Edge
	keyNames: string[]
}

function hiddenName(table: YdbTable, name: string) {
	let columns = Object.values(getTableColumns(table))
	while (columns.some((column) => column.name === name)) name += '_'
	return name
}

function joinParent(table: YdbTable, source: SQL, { rows, edge, keyNames }: Parent) {
	let { through, throughTable } = edge.relation
	let partition = edge.target
	let hidden: SQL[] = []
	let keys: (YdbColumn | SQL)[] = partition
	if (through) {
		checkTable(throughTable)
		let link = joinAlias(table, 'link')
		let target = keyColumns(through.target)
		let on = joinKeys(
			edge.target,
			target.map((column) => column.name),
			link
		)
		source.append(sql` INNER JOIN ${throughTable} AS ${sql.identifier(link)} ON ${on}`)

		// A target can belong to several parents. Rank and group by the junction's
		// parent key, which can differ in width from the target key.
		partition = keyColumns(through.source).map((field) => aliasedTableColumn(field, link))
		keys = partition.map((field, i) => {
			let label = sql.identifier(hiddenName(table, '__parent' + i))
			hidden.push(sql`${field} AS ${label}`)
			return sql`${table}.${label}`
		})
	}
	let alias = joinAlias(table, 'p')
	let on = joinKeys(partition, keyNames, alias)
	source.append(sql` LEFT SEMI JOIN ${rows} AS ${sql.identifier(alias)} ON ${on}`)
	return { partition, hidden, keys }
}

function windowFields(
	table: YdbTable,
	fields: YdbColumn[],
	partitionKeys: YdbColumn[],
	orderBy: SQL
) {
	let label = hiddenName(table, '__position')
	let partition = sql.join(partitionKeys, sql`, `)
	let projected = fields.map((field) => sql`${field} AS ${sql.identifier(field.name)}`)
	projected.push(
		sql`ROW_NUMBER() OVER (PARTITION BY ${partition}${orderBy}) AS ${sql.identifier(label)}`
	)
	return { fields: sql.join(projected, sql`, `), rank: sql`${table}.${sql.identifier(label)}` }
}

function page(table: YdbTable, rows: SQL, rank: SQL, offset: number, limit: number | undefined) {
	let lower = offset ? sql`${rank} > ${new Uint64(BigInt(offset))}` : undefined
	let upper =
		limit === undefined
			? undefined
			: sql`${rank} <= ${new Uint64(BigInt(offset) + BigInt(limit))}`
	return sql`${rows} = SELECT * FROM ${rows} AS ${table} WHERE ${and(lower, upper)};\n`
}

function collection(edge: Edge, name: string) {
	let data = sql`${sql.identifier(name)}.items`
	if (!(edge.relation instanceof One)) return sql`COALESCE(${data}, [])`
	if (
		edge.relation.optional ||
		(edge.config.where !== undefined && edge.config.where !== EmptyFilter)
	)
		return data
	return sql`Unwrap(${data}, 'Missing required YDB relation')`
}

function aggregate(row: SQL, one: boolean, rank: SQL | undefined) {
	if (one) return sql`SOME(${row})`
	if (!rank) return sql`AGGREGATE_LIST(${row})`
	// Partition aggregates have no input order. Sort by the window position, not the projected fields.
	return sql`ListMap(ListSort(AGGREGATE_LIST(AsTuple(${rank}, ${row})), ($x) -> ($x.0)), ($x) -> ($x.1))`
}

export function relationalSQL(
	schema: TablesRelationalConfig,
	root: TableRelationalConfig,
	config: unknown = {},
	first: boolean
) {
	let statements = sql.empty()
	let index = 0

	function build(
		current: TableRelationalConfig,
		input: unknown,
		parent?: Parent
	): BuildRelationalQueryResult {
		let id = index++
		let table = current.table
		checkTable(table)
		let one = parent ? parent.edge.relation instanceof One : first
		let params = options(input, one)
		let nested = children(schema, current, params.with)
		let columns = getTableColumns(table)
		let selected = selection(columns, params.columns)
		let decoders: BuildRelationalQueryResult['selection'] = []
		let output = selected.map((key) => {
			let field = columns[key]!
			if (!isNoop(field.mapFromDriverValue))
				decoders.push({ fieldType: 'Column', field, key })
			return sql`${field} AS ${sql.identifier(key)}`
		})

		let extras = params.extras && extraFields(table, params.extras)
		if (extras?.sql) {
			for (let field of extras.selection) {
				if (selected.includes(field.key) || nested.some((edge) => edge.key === field.key))
					throw new Error(`Duplicate relational field "${current.name}.${field.key}"`)
				decoders.push(field)
			}
			output.push(new SQL(extras.sql))
		}
		if (!output.length && !nested.length)
			throw new Error(`No fields selected for "${current.name}"`)

		let relation = parent?.edge.relation
		let where = and(
			predicate(table, params.where),
			relation?.isFilterReversed ? undefined : predicate(table, relation?.where)
		)
		let order =
			params.orderBy === undefined ? undefined : relationsOrderToSQL(table, params.orderBy)
		if (!parent && order) {
			orderColumns(order, (field) => {
				let name = field.name
				if (
					(selected.includes(name) && columns[name] !== field) ||
					nested.some((edge) => edge.key === name) ||
					extras?.selection.some((extra) => extra.key === name)
				)
					throw new Error(`ORDER BY column "${name}" is shadowed by a relational field`)
			})
		}
		let orderBy = order ? sql` ORDER BY ${new SQL(order)}` : sql.empty()
		let source = sql` FROM ${table}`
		let keys: (YdbColumn | SQL)[] = []
		let rank: SQL | undefined
		let fields = sql`${table}.*`
		let rows = sql.raw('$r' + id)

		if (parent) {
			let link = joinParent(table, source, parent)
			keys = link.keys
			if (order || params.limit !== undefined || params.offset !== undefined) {
				// Extra SQL may depend on columns omitted from the public projection.
				let projected = extras?.sql
					? Object.values(columns)
					: selected.map((key) => columns[key]!)
				let needed = new Set([...parent.edge.target, ...projected])
				for (let edge of nested) {
					for (let field of edge.source) needed.add(field)
				}
				let window = windowFields(table, [...needed], link.partition, orderBy)
				rank = window.rank
				fields = window.fields
			}
			if (link.hidden.length) fields.append(sql`, ${sql.join(link.hidden, sql`, `)}`)
		}

		if (where) source.append(sql` WHERE ${where}`)
		let limit = one ? 1 : params.limit
		let offset = params.offset ?? 0
		if (!parent) {
			if (offset && limit === undefined) throw new Error('YQL requires LIMIT with OFFSET')
			if (!nested.length || limit !== undefined) source.append(orderBy)
			if (limit !== undefined) source.append(sql` LIMIT ${new Uint64(BigInt(limit))}`)
			if (offset) source.append(sql` OFFSET ${new Uint64(BigInt(offset))}`)
			if (!nested.length)
				return {
					sql: sql`SELECT ${sql.join(output, sql`, `)}${source}`,
					selection: decoders,
				}
		}

		let bindings = nested.map((edge, i) => {
			let keyNames = edge.source.map((c) => c.name)
			let filter = edge.relation.isFilterReversed && predicate(table, edge.relation.where)
			if (filter) {
				// NULL cannot match on either join. Masking one key keeps the parent
				// while excluding its children even when another row shares the key.
				keyNames[0] = hiddenName(table, '__filter' + i)
				fields.append(
					sql`, IF(${filter}, ${edge.source[0]!}, NULL) AS ${sql.identifier(keyNames[0])}`
				)
			}
			return { rows, edge, keyNames }
		})
		// Restrict children to the selected parents before ranking or grouping. Sibling
		// collections are joined only after aggregation so their rows never multiply.
		statements.append(sql`${rows} = SELECT ${fields}${source};\n`)
		if (rank && (limit !== undefined || offset)) {
			statements.append(page(table, rows, rank, offset, limit))
		}

		let from = sql` FROM ${rows} AS ${table}`
		for (let link of bindings) {
			let { edge } = link
			let name = joinAlias(table, 'j' + index)
			let grouped = build(edge.child, edge.config, link)
			if (grouped.selection.length) {
				decoders.push({
					fieldType: 'Nested',
					field: edge.child.table,
					key: edge.key,
					selection: grouped.selection,
					isArray: edge.relation.relationType === 'many',
				})
			}
			let on = joinKeys(
				link.keyNames.map((key) => sql`${table}.${sql.identifier(key)}`),
				link.keyNames.map((_, i) => 'k' + i),
				name
			)
			from.append(sql` LEFT JOIN ${grouped.sql} AS ${sql.identifier(name)} ON ${on}`)
			output.push(sql`${collection(edge, name)} AS ${sql.identifier(edge.key)}`)
		}
		let projection = sql.join(output, sql`, `)
		if (!parent) return { sql: sql`SELECT ${projection}${from}${orderBy}`, selection: decoders }

		let names = sql.join(
			keys.map((field, i) => sql`${field} AS ${sql.identifier('k' + i)}`),
			sql`, `
		)
		let items = aggregate(sql`AsStruct(${projection})`, one, rank)
		let grouped = sql.raw('$g' + id)
		statements.append(
			sql`${grouped} = SELECT ${names}, ${items} AS items${from} GROUP BY ${sql.join(keys, sql`, `)};\n`
		)
		return { sql: grouped, selection: decoders }
	}

	let result = build(root, config)
	return { sql: bindQuery(statements.append(result.sql)), selection: result.selection }
}
