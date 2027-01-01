import { Uint64 } from '@ydbjs/value/primitive'
import {
	QueryPromise,
	SQL,
	entityKind,
	getColumnTable,
	getOriginalColumnFromAlias,
	getTableColumns,
	getTableName,
	makeDefaultQueryMapper,
	sql,
} from 'drizzle-orm'
import type { SelectedFieldsOrdered } from 'drizzle-orm/operations'
import type { SelectResult } from 'drizzle-orm/query-builders/select.types'
import { orderColumns } from './order-columns.js'
import { YdbColumn, YdbTable } from './core.js'
import { checkPredicate, checkTable, compile } from './dialect.js'
import type { ExecuteOptions, Session } from './session.js'

type Field = YdbColumn | SQL | SQL.Aliased
export type YdbSelection = Record<string, Field | YdbTable | Record<string, Field>>

type Row<
	Fields extends YdbSelection | undefined,
	From extends YdbTable,
	Joined extends Record<string, YdbTable>,
	Nullable extends string,
	Tables = Record<From['_']['name'], From> & Joined,
> = SelectResult<
	Fields extends undefined
		? keyof Joined extends never
			? From['_']['columns']
			: Tables
		: Fields,
	'partial',
	{ [K in keyof Tables & string]: K extends Nullable ? 'nullable' : 'not-null' }
>

interface Join {
	table: YdbTable
	kind: 'inner' | 'left'
	on: SQL
}

interface SelectConfig {
	from: YdbTable
	fields: YdbSelection | undefined
	joins: Join[]
	where?: SQL | undefined
	orderBy?: (YdbColumn | SQL)[]
	limit?: number
	offset?: number
}

function projection({ from, fields, joins, orderBy }: SelectConfig) {
	let sources = new Map<YdbTable, 'inner' | 'left'>([[from, 'inner']])
	for (let { table, kind } of joins) sources.set(table, kind)
	fields ??= joins.length
		? Object.fromEntries(Array.from(sources.keys(), (table) => [getTableName(table), table]))
		: getTableColumns(from)

	let columns: SelectedFieldsOrdered<YdbColumn> = []
	let groups = new Map<string, YdbTable>()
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
		let nested = field instanceof YdbTable ? getTableColumns(field) : field
		let entries = Object.entries(nested)
		if (!entries.length) throw new Error(`Empty SELECT projection "${name}"`)
		let owner: YdbTable | undefined
		let mixed = false
		for (let [key, value] of entries) {
			add([name, key], value)
			if (value instanceof YdbColumn) {
				let table = getColumnTable<YdbTable>(value)
				if (owner && owner !== table) mixed = true
				owner = table
			}
		}
		if (!mixed && owner && sources.get(owner) === 'left') groups.set(name, owner)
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
			let column = Object.values(getTableColumns(table)).find((value) => value.notNull)
			if (!column) {
				throw new Error(
					`LEFT JOIN projection "${name}" requires a non-nullable column in "${getTableName(table)}"`
				)
			}
			index = expressions.push(column) - 1
		}
		markers.set(name, index)
	}

	if (orderBy) orderColumns(orderBy, (column) => aliases.add(column.name))
	let next = 0
	let list = expressions.map((field) => {
		if (field instanceof SQL.Aliased)
			return sql`${field.sql} AS ${sql.identifier(field.fieldAlias)}`
		if (field instanceof YdbColumn && field.isAlias) {
			let source = getOriginalColumnFromAlias(field)
			while (source.isAlias) source = getOriginalColumnFromAlias(source)
			return sql`${source} AS ${field}`
		}
		while (aliases.has('c' + next)) next++
		return sql`${field} AS ${sql.identifier('c' + next++)}`
	})
	return { list, columns, markers }
}

function pagination(value: number, clause: string) {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`${clause} must be a non-negative safe integer`)
	}
	return new Uint64(BigInt(value))
}

function build(config: SelectConfig) {
	let { list, columns, markers } = projection(config)
	let query = sql`SELECT ${sql.join(list, sql`, `)} FROM ${config.from}`
	for (let { table, kind, on } of config.joins) {
		let join = kind === 'left' ? sql`LEFT JOIN` : sql`INNER JOIN`
		query.append(sql` ${join} ${table} ON ${on}`)
	}
	if (config.where) query.append(sql` WHERE ${config.where}`)
	if (config.orderBy?.length) query.append(sql` ORDER BY ${sql.join(config.orderBy, sql`, `)}`)
	if (config.limit !== undefined) query.append(sql` LIMIT ${pagination(config.limit, 'LIMIT')}`)
	if (config.offset !== undefined) {
		if (config.limit === undefined) throw new Error('YQL requires LIMIT with OFFSET')
		query.append(sql` OFFSET ${pagination(config.offset, 'OFFSET')}`)
	}
	return { query, columns, markers }
}

export class YdbSelect<
	Fields extends YdbSelection | undefined,
	From extends YdbTable,
	Joined extends Record<string, YdbTable> = {},
	Nullable extends string = never,
> extends QueryPromise<Row<Fields, From, Joined, Nullable>[]> {
	static override readonly [entityKind] = 'YdbSelect'
	#session: Pick<Session, 'all'>
	#config: SelectConfig

	constructor(session: Pick<Session, 'all'>, config: SelectConfig) {
		super()
		this.#session = session
		this.#config = config
	}

	#join<T extends YdbTable, Kind extends Join['kind']>(table: T, kind: Kind, on: SQL) {
		checkTable(table)
		if (!(on instanceof SQL)) throw new TypeError('Expected a SQL condition in JOIN')
		checkPredicate(on)
		let { joins, from } = this.#config
		let name = getTableName(table)
		if (
			name === getTableName(from) ||
			joins.some((join) => getTableName(join.table) === name)
		) {
			throw new Error(`Duplicate table "${name}" in JOIN`)
		}
		return new YdbSelect<
			Fields,
			From,
			Joined & Record<T['_']['name'], T>,
			Nullable | (Kind extends 'left' ? T['_']['name'] : never)
		>(this.#session, { ...this.#config, joins: [...joins, { table, kind, on }] })
	}

	innerJoin<T extends YdbTable>(table: T, on: SQL) {
		return this.#join(table, 'inner', on)
	}

	leftJoin<T extends YdbTable>(table: T, on: SQL) {
		return this.#join(table, 'left', on)
	}

	#with(options: Partial<SelectConfig>) {
		return new YdbSelect<Fields, From, Joined, Nullable>(this.#session, {
			...this.#config,
			...options,
		})
	}

	where(where: SQL | undefined) {
		if (this.#config.where)
			throw new Error('Combine multiple where() conditions with and() or or().')
		if (where !== undefined && !(where instanceof SQL))
			throw new TypeError('Expected a SQL condition in where()')
		if (where) checkPredicate(where)
		return this.#with({ where })
	}

	orderBy(...orderBy: (YdbColumn | SQL)[]) {
		return this.#with({ orderBy })
	}

	limit(limit: number) {
		return this.#with({ limit })
	}

	offset(offset: number) {
		return this.#with({ offset })
	}

	toSQL() {
		return compile(build(this.#config).query)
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

export function select<Fields extends YdbSelection | undefined = undefined>(
	session: Pick<Session, 'all'>,
	fields?: Fields
) {
	if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields))) {
		throw new TypeError('Expected an object of fields in select()')
	}
	return {
		from<From extends YdbTable>(from: From) {
			checkTable(from)
			return new YdbSelect<Fields, From>(session, { from, fields, joins: [] })
		},
	}
}
