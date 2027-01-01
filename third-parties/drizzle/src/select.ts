import { Uint64 } from '@ydbjs/value/primitive'
import {
	Param,
	QueryPromise,
	SQL,
	type SQLChunk,
	ValueRows,
	entityKind,
	getColumnTable,
	getOriginalColumnFromAlias,
	makeDefaultQueryMapper,
	sql,
} from 'drizzle-orm'
import type { SelectedFieldsOrdered } from 'drizzle-orm/operations'
import type {
	SelectResult,
	GetSelectTableSelection as SourceFields,
	GetSelectTableName as SourceName,
} from 'drizzle-orm/query-builders/select.types'
import { orderColumns } from './order-columns.js'
import { YdbColumn } from './columns.js'
import { YdbIndexView, YdbTable } from './table.js'
import { YdbFulltextScore } from './fulltext.js'
import { YdbHybridRank } from './hybrid.js'
import { combine } from './set-operators.js'
import { checkPredicate, compile } from './dialect.js'
import {
	type Derived,
	type ProjectedField,
	type Relation,
	type Source,
	type YdbCTE,
	YdbSubquery,
	bindCTEs,
	derived,
	relation,
	sourceFields,
	sourceName,
	sourceSQL,
} from './sources.js'
import type { ExecuteOptions, Session } from './session.js'

export type { YdbCTE } from './sources.js'

type FromSource<S extends Source> = S extends YdbIndexView<infer T> ? T : Extract<S, Relation>
type Field = YdbColumn | SQL | SQL.Aliased
export type YdbSelection = Record<string, Field | Relation | Record<string, Field>>

type Selection<Fields, From extends Relation, Joined> = Fields extends undefined
	? keyof Joined extends never
		? SourceFields<From>
		: Record<SourceName<From>, From> & Joined
	: Fields

type JoinedWith<Joined, T extends Source> = Joined &
	Record<SourceName<FromSource<T>>, FromSource<T>>
type Expressions<S> = {
	[K in keyof S]: S[K] extends SQL.Aliased<infer V>
		? SQL<V>
		: S[K] extends Field | Relation
			? S[K]
			: Expressions<S[K]>
}
type Condition<S> = SQL | undefined | ((fields: Expressions<S>) => SQL | undefined)
type Grouping<S> = Field[] | [(fields: S) => Field | Field[]]

type Row<
	Fields extends YdbSelection | undefined,
	From extends Relation,
	Joined extends Record<string, Relation>,
	Nullable extends string,
	Tables = Record<SourceName<From>, From> & Joined,
	Projection = Selection<Fields, From, Joined>,
> = SelectResult<
	{
		[K in keyof Projection]: Projection[K] extends YdbSubquery
			? SourceFields<Projection[K]>
			: Projection[K]
	},
	'partial',
	Record<Exclude<keyof Tables & string, Nullable>, 'not-null'> & Record<Nullable, 'nullable'>
>

let joinSQL = {
	inner: sql`INNER JOIN`,
	left: sql`LEFT JOIN`,
	right: sql`RIGHT JOIN`,
	full: sql`FULL JOIN`,
	cross: sql`CROSS JOIN`,
}

interface Join {
	table: Source
	kind: keyof typeof joinSQL
	on: SQL | undefined
}

interface SelectConfig {
	combined?: ReturnType<typeof plan>
	from: Source
	ctes: readonly YdbCTE[]
	distinct: boolean
	fields: YdbSelection | undefined
	joins: Join[]
	where?: SQL | undefined
	orderBy?: Field[] | YdbHybridRank
	groupBy?: Field[]
	having?: SQL | undefined
	limit?: number
	offset?: number
}

function expression(field: Field) {
	if (field instanceof SQL.Aliased) return field.sql
	if (field instanceof YdbColumn) {
		while (field.isAlias) field = getOriginalColumnFromAlias(field)
	}
	return field
}

function implicitFields(sources: Iterable<Relation>) {
	return Object.fromEntries(Array.from(sources, (table) => [sourceName(table), table]))
}

function callbackFields<T>(
	{ from, joins, fields, combined }: SelectConfig,
	clause: 'predicate' | 'groupBy' | 'orderBy',
	joining?: Source
): T {
	if (combined && clause === 'orderBy') {
		// Two keys may select the same column on the left and different columns on the right.
		return Object.fromEntries(
			combined.projected.map(({ key, name, field }) => [key, expression(field).as(name)])
		) as T
	}
	if (!fields) {
		if (!joins.length && !joining) return sourceFields(relation(from)) as T
		let sources = [relation(from), ...joins.map(({ table }) => relation(table))]
		if (joining) sources.push(relation(joining))
		return implicitFields(sources) as T
	}
	if (clause === 'orderBy') return fields as T
	// Predicate and grouping callbacks run before SELECT aliases are visible in YQL.
	let result: YdbSelection = Object.create(null)
	for (let [key, field] of Object.entries(fields)) {
		if (field instanceof YdbColumn || field instanceof SQL || field instanceof SQL.Aliased)
			result[key] = expression(field)
		else if (field instanceof YdbTable || field instanceof YdbSubquery) result[key] = field
		else
			result[key] = Object.fromEntries(
				Object.entries(field).map(([k, v]) => [k, expression(v)])
			)
	}
	return result as T
}

function clauses<T>(
	config: SelectConfig,
	clause: 'orderBy' | 'groupBy',
	input: Grouping<T>
): Field[] {
	let [first] = input
	if (typeof first === 'function' && input.length !== 1)
		throw new TypeError('Expected a single selection callback')
	let value = typeof first === 'function' ? first(callbackFields<T>(config, clause)) : input
	let list = Array.isArray(value) ? value : [value]
	for (let field of list) {
		if (!(field instanceof YdbColumn || field instanceof SQL || field instanceof SQL.Aliased))
			throw new TypeError(`Expected a column or SQL expression in ${clause}()`)
		if (clause === 'groupBy') checkPredicate(field instanceof SQL ? field : sql`${field}`)
	}
	return list as Field[]
}

function projection(
	{ from, fields, joins, groupBy, having, distinct, orderBy: order }: SelectConfig,
	nested: boolean
) {
	let sources = new Map<Relation, boolean>([[relation(from), false]])
	for (let { table, kind } of joins) {
		// RIGHT and FULL may leave the entire left input unmatched, including prior joins.
		if (kind === 'right' || kind === 'full') {
			for (let previous of sources.keys()) sources.set(previous, true)
		}
		sources.set(relation(table), kind === 'left' || kind === 'full')
	}
	fields ??= joins.length ? implicitFields(sources.keys()) : sourceFields(relation(from))

	let columns: Exclude<SelectedFieldsOrdered<YdbColumn>[number], { fieldType: 'Subquery' }>[] = []
	let groups = new Map<string, Relation>()
	let aliases = new Set<string>()
	function reserveAlias(name: string) {
		if (aliases.has(name)) throw new Error(`Duplicate SELECT alias "${name}"`)
		aliases.add(name)
	}

	function add(path: string[], field: Field) {
		if (path.at(-1) === '__proto__') throw new Error('Unsupported projection key "__proto__"')
		if (field instanceof YdbColumn) {
			if (!sources.has(getColumnTable(field))) {
				throw new Error(
					`Column "${field.name}" belongs to a table missing from FROM or JOIN`
				)
			}
			if (field.isAlias) reserveAlias(field.name)
			columns.push({ path, field, fieldType: 'Column' })
		} else if (field instanceof SQL) {
			columns.push({ path, field, fieldType: 'SQL' })
		} else if (field instanceof SQL.Aliased) {
			reserveAlias(field.fieldAlias)
			columns.push({ path, field, fieldType: 'SQL.Aliased' })
		} else {
			throw new TypeError(`Invalid SELECT field "${path.join('.')}"`)
		}
	}

	for (let [name, field] of Object.entries(fields)) {
		if (field instanceof YdbColumn || field instanceof SQL || field instanceof SQL.Aliased) {
			add([name], field)
			continue
		}
		// Drizzle's default mapper reuses existing properties for nested objects.
		if (name in Object.prototype) throw new Error(`Unsupported projection key "${name}"`)
		if (nested)
			throw new Error(
				'Select individual fields before using a joined or nested result as a subquery'
			)
		let group =
			field instanceof YdbTable || field instanceof YdbSubquery ? sourceFields(field) : field
		let entries = Object.entries(group)
		if (!entries.length) throw new Error(`Empty SELECT projection "${name}"`)
		let owner: Relation | undefined
		let mixed = false
		for (let [key, value] of entries) {
			add([name, key], value)
			if (value instanceof YdbColumn) {
				let table = getColumnTable<YdbTable>(value)
				if (owner && owner !== table) mixed = true
				owner = table
			}
		}
		if (!mixed && owner && sources.get(owner)) groups.set(name, owner)
	}
	if (!columns.length) throw new Error('SELECT requires at least one field')

	let expressions = columns.map(({ field }) => field)
	let markers = new Map<string, number>()
	for (let [name, table] of groups) {
		// A matched row can have NULL in every requested field. Reuse a selected
		// non-null column or project one extra column solely to detect a match.
		let index = expressions.findIndex(
			(value) =>
				value instanceof YdbColumn && value.notNull && getColumnTable(value) === table
		)
		if (index === -1) {
			let column = Object.values(sourceFields(table)).find((value) => value.notNull)
			if (!column) {
				throw new Error(
					`Outer join projection "${name}" requires a non-nullable column in "${sourceName(table)}"`
				)
			}
			// A hidden key must not affect grouping or distinguish otherwise identical rows.
			let marker =
				groupBy?.length || having
					? sql`IF(COUNT(${column}) > 0ul, true, null)`
					: distinct
						? sql`IF(${column} IS NOT NULL, true, null)`
						: column
			index = expressions.push(marker) - 1
		}
		markers.set(name, index)
	}

	let orderBy = order instanceof YdbHybridRank ? [order.query] : order
	let next = 0
	let projected: ProjectedField[] = []
	let projectedNames =
		groupBy?.length ||
		distinct ||
		aliases.size ||
		(nested && orderBy?.length) ||
		(from instanceof YdbIndexView &&
			expressions.some((field) => field instanceof YdbFulltextScore))
			? new Map<Field, string>()
			: undefined
	let reserved = orderBy && !nested && projectedNames ? new Set(aliases) : aliases
	if (orderBy && !nested) orderColumns(orderBy, (column) => reserved.add(column.name))
	let list = expressions.map((field, index) => {
		let name: string
		if (field instanceof SQL.Aliased) name = field.fieldAlias
		else if (field instanceof YdbColumn && field.isAlias) name = field.name
		else if (nested) {
			name = columns[index]!.path[0]!
			reserveAlias(name)
		} else {
			while (reserved.has('c' + next)) next++
			name = 'c' + next++
		}
		if (nested) {
			let column = columns[index]!
			let notNull =
				field instanceof YdbColumn && field.notNull && !sources.get(getColumnTable(field))
			projected.push({ key: column.path[0]!, name, field: column.field, notNull })
		}

		let value = expression(field)
		projectedNames?.set(value, name)
		return sql`${value} AS ${sql.identifier(name)}`
	})
	return { list, columns, markers, projected, projectedNames, aliases }
}

function rewrite<T>(items: T[], map: (item: T) => T) {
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

function pagination(value: number, clause: string) {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`${clause} must be a non-negative safe integer`)
	}
	return new Uint64(BigInt(value))
}

// SQL.append() can change an attached predicate even after it becomes part of a subquery.
class IndexPredicate extends SQL {
	static override readonly [entityKind] = 'YdbIndexPredicate'
	readonly table: YdbTable

	constructor(table: YdbTable, predicate: SQL) {
		super([predicate])
		this.table = table
	}
}

function plan(config: SelectConfig, nested: boolean) {
	let { list, columns, markers, projected, projectedNames, aliases } = projection(config, nested)
	let requires: YdbCTE[] = []
	let keyword = config.distinct ? sql`SELECT DISTINCT` : sql`SELECT`
	let query = sql`${keyword} ${sql.join(list, sql`, `)} FROM ${sourceSQL(config.from, requires)}`
	for (let { table, kind, on } of config.joins) {
		query.append(sql` ${joinSQL[kind]} ${sourceSQL(table, requires)}`)
		if (on) query.append(sql` ON ${on}`)
	}
	if (config.where) {
		let where =
			config.from instanceof YdbIndexView
				? new IndexPredicate(config.from.table, config.where)
				: config.where
		query.append(sql` WHERE ${where}`)
	}
	if (config.groupBy?.length) query.append(sql` GROUP BY ${sql.join(config.groupBy, sql`, `)}`)
	if (config.having) query.append(sql` HAVING ${config.having}`)
	return { query, columns, markers, projected, projectedNames, aliases, requires }
}

function orderExpression(
	field: SQLChunk,
	names: Map<Field, string>,
	aliases: Set<string>
): SQLChunk {
	if (field instanceof YdbColumn) {
		if (field.isAlias) return field
		let name = names.get(field)
		if (name) return sql.identifier(name)
		for (let [source, alias] of names) {
			if (
				source instanceof YdbColumn &&
				source.name === field.name &&
				getColumnTable(source) === getColumnTable(field)
			)
				return sql.identifier(alias)
		}
		// A repeated expression has several output names but only one entry in the lookup map.
		if (aliases.has(field.name))
			throw new Error(`ORDER BY column "${field.name}" is shadowed by a SELECT alias`)
	}
	if (field instanceof SQL) {
		let name = names.get(field)
		if (name) return sql.identifier(name)
		return new SQL(field.queryChunks.map((chunk) => orderExpression(chunk, names, aliases)))
	}
	return field
}

function build(config: SelectConfig, mode: 'query' | 'nested' | 'branch' = 'query') {
	if (mode === 'nested' && config.ctes.length)
		throw new Error('Declare named expressions in the outer query')
	let { query, columns, markers, projected, projectedNames, aliases, requires } =
		config.combined ?? plan(config, mode !== 'query')
	if (config.combined) query = sql`${query}`
	if (config.orderBy instanceof YdbHybridRank) {
		if (
			config.combined ||
			config.from !== config.orderBy.table ||
			config.joins.length ||
			config.groupBy ||
			config.distinct
		)
			throw new Error(
				'HybridRank requires a read from its base table without VIEW, joins, grouping, DISTINCT or UNION'
			)
		if (config.limit === undefined) throw new Error('HybridRank requires a LIMIT')
		query.append(sql` ORDER BY ${config.orderBy.query}`)
	} else if (config.orderBy?.length) {
		let order = projectedNames
			? config.orderBy.map((field) => orderExpression(field, projectedNames, aliases))
			: config.orderBy
		query.append(sql` ORDER BY ${sql.join(order, sql`, `)}`)
	}
	if (config.limit !== undefined) query.append(sql` LIMIT ${pagination(config.limit, 'LIMIT')}`)
	if (config.offset !== undefined) {
		if (config.limit === undefined) throw new Error('YQL requires LIMIT with OFFSET')
		query.append(sql` OFFSET ${pagination(config.offset, 'OFFSET')}`)
	}
	if (mode === 'query') query = bindQuery(query, config.ctes, requires)
	return { query, columns, markers, projected, aliases, requires }
}

export interface Operand<R> extends QueryPromise<R[]> {
	readonly _: { dynamic: boolean }
	getSQL(): SQL
}

type Combined = 'where' | 'having' | 'groupBy' | 'join'

export interface WithBuilder<Name extends string> {
	as<
		Fields extends YdbSelection | undefined,
		From extends Relation,
		Joined extends Record<string, Relation>,
		Nullable extends string,
		Used extends string,
	>(
		query: YdbSelect<Fields, From, Joined, Nullable, Used>
	): Derived<Name, Row<Fields, From, Joined, Nullable>, true>
}

export class YdbSelect<
	Fields extends YdbSelection | undefined = {},
	From extends Relation = Relation,
	Joined extends Record<string, Relation> = {},
	Nullable extends string = never,
	Used extends string = 'dynamic',
> extends QueryPromise<Row<Fields, From, Joined, Nullable>[]> {
	static override readonly [entityKind] = 'YdbSelect'
	declare readonly _: { dynamic: 'dynamic' extends Used ? true : false }
	#session: Pick<Session, 'all'>
	#config: SelectConfig
	#dynamic = false

	constructor(session: Pick<Session, 'all'>, config: SelectConfig) {
		super()
		this.#session = session
		this.#config = config
	}

	#join<T extends Source, Kind extends Join['kind']>(
		table: T,
		kind: Kind,
		on: Condition<Selection<Fields, From, JoinedWith<Joined, T>>>
	) {
		if (this.#config.combined) throw new Error('Apply JOIN before UNION or join a subquery')
		if (typeof on === 'function') on = on(callbackFields(this.#config, 'predicate', table))
		if (kind !== 'cross') {
			if (!(on instanceof SQL)) throw new TypeError('Expected a SQL condition in JOIN')
			checkPredicate(on)
		}
		let { joins, from } = this.#config
		let name = sourceName(relation(table))
		if (
			name === sourceName(relation(from)) ||
			joins.some((join) => sourceName(relation(join.table)) === name)
		) {
			throw new Error(`Duplicate table "${name}" in JOIN`)
		}
		joins.push({ table, kind, on })
		return this as unknown as YdbSelect<
			Fields,
			From,
			JoinedWith<Joined, T>,
			| Nullable
			| (Kind extends 'left' | 'full' ? SourceName<FromSource<T>> : never)
			| (Kind extends 'right' | 'full' ? SourceName<From> | (keyof Joined & string) : never),
			Used
		>
	}

	innerJoin<T extends Source>(
		this: 'join' extends Used ? never : this,
		table: T,
		on: Condition<Selection<Fields, From, JoinedWith<Joined, T>>>
	) {
		return this.#join(table, 'inner', on)
	}

	leftJoin<T extends Source>(
		this: 'join' extends Used ? never : this,
		table: T,
		on: Condition<Selection<Fields, From, JoinedWith<Joined, T>>>
	) {
		return this.#join(table, 'left', on)
	}

	rightJoin<T extends Source>(
		this: 'join' extends Used ? never : this,
		table: T,
		on: Condition<Selection<Fields, From, JoinedWith<Joined, T>>>
	) {
		return this.#join(table, 'right', on)
	}

	fullJoin<T extends Source>(
		this: 'join' extends Used ? never : this,
		table: T,
		on: Condition<Selection<Fields, From, JoinedWith<Joined, T>>>
	) {
		return this.#join(table, 'full', on)
	}

	crossJoin<T extends Source>(this: 'join' extends Used ? never : this, table: T) {
		if (arguments.length > 1) throw new TypeError('CROSS JOIN cannot have an ON condition')
		return this.#join(table, 'cross', undefined)
	}

	/** Subsequent calls replace the same clause, including a previous WHERE or HAVING. */
	$dynamic() {
		this.#dynamic = true
		return this as unknown as YdbSelect<
			Fields,
			From,
			Joined,
			Nullable,
			'join' extends Used ? 'dynamic' | Combined : 'dynamic'
		>
	}

	#set<K extends 'where' | 'having' | 'groupBy' | 'orderBy' | 'limit' | 'offset'>(
		key: K,
		value: SelectConfig[K]
	) {
		if (this.#config.combined && (key === 'where' || key === 'having' || key === 'groupBy'))
			throw new Error(`Apply ${key}() before UNION or select from a subquery`)
		this.#config[key] = value
		return this as unknown as 'dynamic' extends Used
			? this
			: YdbSelect<Fields, From, Joined, Nullable, Used | K>
	}

	where(
		this: 'where' extends Used ? never : this,
		where: Condition<Selection<Fields, From, Joined>>
	) {
		if (!this.#dynamic && this.#config.where)
			throw new Error('Combine multiple where() conditions with and() or or().')
		if (typeof where === 'function') where = where(callbackFields(this.#config, 'predicate'))
		if (where !== undefined && !(where instanceof SQL))
			throw new TypeError('Expected a SQL condition in where()')
		if (where)
			checkPredicate(
				where,
				this.#config.from instanceof YdbIndexView ? this.#config.from.table : undefined
			)
		return this.#set('where', where)
	}

	groupBy(
		this: 'groupBy' extends Used ? never : this,
		...groupBy: Grouping<Expressions<Selection<Fields, From, Joined>>>
	) {
		return this.#set('groupBy', clauses(this.#config, 'groupBy', groupBy))
	}

	having(
		this: 'having' extends Used ? never : this,
		having: Condition<Selection<Fields, From, Joined>>
	) {
		if (!this.#dynamic && this.#config.having)
			throw new Error('Combine multiple having() conditions with and() or or().')
		if (typeof having === 'function') having = having(callbackFields(this.#config, 'predicate'))
		if (having !== undefined && !(having instanceof SQL))
			throw new TypeError('Expected a SQL condition in having()')
		if (having) checkPredicate(having)
		return this.#set('having', having)
	}

	orderBy(
		this: 'orderBy' extends Used ? never : this,
		...orderBy: Grouping<Selection<Fields, From, Joined>> | [YdbHybridRank]
	) {
		if (orderBy[0] instanceof YdbHybridRank) {
			if (orderBy.length !== 1)
				throw new Error('HybridRank must be the only ORDER BY expression')
			return this.#set('orderBy', orderBy[0])
		}
		return this.#set(
			'orderBy',
			clauses(this.#config, 'orderBy', orderBy as Grouping<Selection<Fields, From, Joined>>)
		)
	}

	limit(this: 'limit' extends Used ? never : this, limit: number) {
		return this.#set('limit', limit)
	}

	offset(this: 'offset' extends Used ? never : this, offset: number) {
		return this.#set('offset', offset)
	}

	static writeSource(source: unknown) {
		if (!(source instanceof YdbSelect))
			throw new TypeError('Expected a YDB SELECT as the write source')
		let { query, projected, requires } = build(source.#config, 'branch')
		return { query, projected, requires, ctes: source.#config.ctes }
	}

	#union(other: Operand<Row<Fields, From, Joined, Nullable>>, all: boolean) {
		if (!(other instanceof YdbSelect)) throw new TypeError('Expected a YDB SELECT for UNION')
		let left = build(this.#config, 'branch')
		let right = build(other.#config, 'branch')
		let query = combine(left, right, all)
		let projected = left.projected.map((field, i) => ({
			...field,
			notNull: field.notNull && right.projected[i]!.notNull,
		}))
		let projectedNames = new Map(projected.map(({ field, name }) => [expression(field), name]))
		let { from, fields, ctes } = this.#config
		this.#config = {
			from,
			fields,
			distinct: false,
			joins: [],
			ctes: [...new Set([...ctes, ...other.#config.ctes])],
			combined: {
				...left,
				query,
				projected,
				projectedNames,
				requires: [...left.requires, ...right.requires],
			},
		}
		return this as unknown as YdbSelect<
			Fields,
			From,
			Joined,
			Nullable,
			Combined | Extract<Used, 'dynamic'>
		>
	}

	union(other: Operand<Row<Fields, From, Joined, Nullable>>) {
		return this.#union(other, false)
	}

	unionAll(other: Operand<Row<Fields, From, Joined, Nullable>>) {
		return this.#union(other, true)
	}

	#as<Name extends string, With extends boolean>(
		name: Name,
		withClause: With
	): Derived<Name, Row<Fields, From, Joined, Nullable>, With> {
		let { query, projected, requires } = build(this.#config, 'nested')
		return derived(query, projected, requires, name, withClause)
	}

	as<Name extends string>(name: Name): Derived<Name, Row<Fields, From, Joined, Nullable>, false> {
		return this.#as(name, false)
	}

	static $with<Name extends string>(name: Name): WithBuilder<Name> {
		return { as: (query) => query.#as(name, true) }
	}

	// Drizzle renders a WITH reference as a table name. Resolve every nested reference
	// before rendering, even without with(), or a physical table could shadow the CTE.
	static #resolveQuery(query: SQL, required?: YdbCTE[]): SQL {
		if (query instanceof IndexPredicate) checkPredicate(query, query.table)

		function resolve(part: SQLChunk): SQLChunk {
			if (part instanceof YdbSelect && required) {
				let nested = build(part.#config, 'nested')
				required.push(...nested.requires)
				return sql`(${YdbSelect.#resolveQuery(nested.query, required)})`
			}
			if (part instanceof YdbSubquery) {
				if (required) {
					let reference = sourceSQL(part, required)
					if (part._.isWith) return reference
				} else if (part._.isWith) {
					throw new Error(`Missing with() binding for "${part._.alias}" in raw SQL`)
				}
				let body = YdbSelect.#resolveQuery(part._.sql, required)
				return body === part._.sql
					? part
					: sql`(${body}) AS ${sql.identifier(part._.alias)}`
			}
			if (part instanceof SQL) return YdbSelect.#resolveQuery(part, required)
			if (part instanceof Param && part.value instanceof SQL)
				return YdbSelect.#resolveQuery(part.value, required)
			if (part instanceof ValueRows) {
				let cells = rewrite(part.cells, (cell) =>
					cell instanceof SQL ? YdbSelect.#resolveQuery(cell, required) : cell
				)
				return cells === part.cells ? part : new ValueRows(cells, part.encoders)
			}
			if (Array.isArray(part)) return rewrite(part, resolve)
			return part
		}
		let chunks = rewrite(query.queryChunks, resolve)
		return chunks === query.queryChunks ? query : new SQL(chunks)
	}

	static bindQuery(query: SQL, ctes?: readonly YdbCTE[], dependencies: readonly YdbCTE[] = []) {
		// In execute(), embedded SELECTs retain their own bindings and output names.
		if (!ctes) return YdbSelect.#resolveQuery(query)
		let required = [...dependencies]
		return bindCTEs(
			YdbSelect.#resolveQuery(query, required),
			ctes,
			required,
			YdbSelect.#resolveQuery
		)
	}

	getSQL() {
		return build(this.#config).query
	}

	toSQL() {
		return compile(this.getSQL())
	}

	override async execute(
		options?: ExecuteOptions
	): Promise<Row<Fields, From, Joined, Nullable>[]> {
		let { query, columns, markers } = build(this.#config)
		let map = makeDefaultQueryMapper<Record<string, unknown>[]>(columns, undefined)
		let rows = await this.#session.all(query, options)
		let results = map(rows)
		for (let [key, index] of markers) {
			for (let i = 0; i < rows.length; i++) {
				if (rows[i]![index] === null) results[i]![key] = null
			}
		}
		return results as Row<Fields, From, Joined, Nullable>[]
	}
}

export interface YdbSelectBuilder<Fields extends YdbSelection | undefined> {
	from<From extends Source>(from: From): YdbSelect<Fields, FromSource<From>, {}, never, never>
}

export function select<Fields extends YdbSelection | undefined = undefined>(
	session: Pick<Session, 'all'>,
	fields?: Fields,
	ctes: readonly YdbCTE[] = [],
	distinct = false
): YdbSelectBuilder<Fields> {
	if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields))) {
		throw new TypeError('Expected an object of fields in select()')
	}
	return {
		from<From extends Source>(from: From) {
			relation(from)
			return new YdbSelect<Fields, FromSource<From>, {}, never, never>(session, {
				from,
				fields,
				joins: [],
				distinct,
				ctes,
			})
		},
	}
}

export let bindQuery = YdbSelect.bindQuery
export let $with = YdbSelect.$with

export function withQueries(session: Pick<Session, 'all'>, ctes: readonly YdbCTE[]) {
	return {
		select<Fields extends YdbSelection | undefined = undefined>(fields?: Fields) {
			return select(session, fields, ctes)
		},
		selectDistinct<Fields extends YdbSelection | undefined = undefined>(fields?: Fields) {
			return select(session, fields, ctes, true)
		},
	}
}

function operator(kind: 'union' | 'unionAll') {
	return function <
		F extends YdbSelection | undefined,
		T extends Relation,
		J extends Record<string, Relation>,
		N extends string,
		U extends string,
	>(
		left: YdbSelect<F, T, J, N, U>,
		right: Operand<Row<F, T, J, N>>,
		...rest: Operand<Row<F, T, J, N>>[]
	) {
		let combined = left[kind](right)
		for (let next of rest) combined[kind](next)
		return combined
	}
}
export let union = operator('union')
export let unionAll = operator('unionAll')
