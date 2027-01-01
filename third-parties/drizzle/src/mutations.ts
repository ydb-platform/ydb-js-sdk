import {
	type GetColumnData,
	QueryPromise,
	SQL,
	ValueRows,
	entityKind,
	getTableColumns,
	sql,
} from 'drizzle-orm'
import type { YdbColumn, YdbTable } from './core.js'
import { checkPredicate, checkTable, compile } from './dialect.js'
import type { ExecuteOptions, Session } from './session.js'

type Writer = Pick<Session, 'run'>
let commands = {
	insert: sql`INSERT INTO`,
	upsert: sql`UPSERT INTO`,
	replace: sql`REPLACE INTO`,
}
type InsertMode = keyof typeof commands
type Values<Model> = { [K in keyof Model]: Model[K] | SQL }
type InsertRow<T extends YdbTable, M extends InsertMode> = Values<
	M extends 'replace' ? T['$inferSelect'] : T['$inferInsert']
>

export interface InsertBuilder<T extends YdbTable, M extends InsertMode> {
	values(input: InsertRow<T, M> | readonly InsertRow<T, M>[]): Mutation
}

export type UpdateSet<T extends YdbTable> = {
	[K in keyof T['_']['columns']]?: T['_']['columns'][K]['_']['isPrimaryKey'] extends true
		? never
		: GetColumnData<T['_']['columns'][K]> | SQL | undefined
}

export class Mutation extends QueryPromise<void> {
	static override readonly [entityKind] = 'YdbMutation'
	#session: Writer
	#query: SQL

	constructor(session: Writer, query: SQL) {
		super()
		this.#session = session
		this.#query = query
	}

	toSQL() {
		return compile(this.#query)
	}

	override execute(options?: ExecuteOptions) {
		return this.#session.run(this.#query, options)
	}
}

function collect(
	table: YdbTable,
	rows: readonly Record<string, unknown>[],
	mode: InsertMode | 'update'
) {
	checkTable(table)
	if (!rows.length) throw new Error('Expected at least one row')
	let schema = getTableColumns(table)
	let fields = Object.entries(schema)
	let columns: YdbColumn[] = []
	let cells: unknown[] = []
	for (let [index, row] of rows.entries()) {
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			throw new TypeError('Expected a row object')
		}
		for (let key of Object.keys(row)) {
			if (!Object.hasOwn(schema, key)) throw new Error(`Unknown column "${key}"`)
		}
		let position = 0
		for (let [key, column] of fields) {
			let own = Object.hasOwn(row, key)
			let value = own ? row[key] : undefined
			if (value === undefined) {
				// REPLACE resets omitted columns even when the row already exists.
				if (
					mode === 'replace' ||
					(mode !== 'update' && (column.notNull || column.primary))
				) {
					throw new Error(`Missing value for column "${key}" in ${mode}`)
				}
				if (!own && key in row && Object.getPrototypeOf(row) !== Object.prototype)
					throw new TypeError(`Use a plain object with "${key}" as an own property`)
				continue
			}
			if (value === null && column.notNull) throw new Error(`Column "${key}" cannot be null`)
			if (mode === 'update' && column.primary) {
				throw new Error(`Cannot update primary key column "${key}"`)
			}
			if (index === 0) columns.push(column)
			if (columns[position++] !== column)
				throw new Error('All rows must specify the same columns')
			cells.push(value)
		}
		if (position !== columns.length) throw new Error('All rows must specify the same columns')
	}
	if (!columns.length) throw new Error(`No values provided for ${mode}`)
	return { columns, cells }
}

export function insert<T extends YdbTable, M extends InsertMode>(
	session: Writer,
	table: T,
	mode: M
): InsertBuilder<T, M> {
	return {
		values(input) {
			let rows = Array.isArray(input) ? input : [input]
			let { columns, cells } = collect(table, rows, mode)
			let names = sql.join(
				columns.map((column) => sql.identifier(column.name)),
				sql`, `
			)
			let values = new ValueRows(cells, columns)
			return new Mutation(
				session,
				sql`${commands[mode]} ${table} (${names}) VALUES ${values}`
			)
		},
	}
}

function filtered(session: Writer, query: SQL) {
	return {
		// Awaiting a builder without a predicate must not silently succeed.
		then(): never {
			throw new Error('Call where() before executing an update or delete')
		},
		where(condition: SQL | undefined) {
			if (!(condition instanceof SQL))
				throw new TypeError('Expected a SQL condition in where()')
			checkPredicate(condition)
			return new Mutation(session, sql`${query} WHERE ${condition}`)
		},
	}
}

export function update<T extends YdbTable>(session: Writer, table: T) {
	return {
		set(values: UpdateSet<T>) {
			let { columns, cells } = collect(table, [values], 'update')
			let assignments = columns.map((column, index) => {
				let value = cells[index]
				if (value instanceof SQL) checkPredicate(value)
				return sql`${sql.identifier(column.name)} = ${sql.param(value, column)}`
			})
			return filtered(session, sql`UPDATE ${table} SET ${sql.join(assignments, sql`, `)}`)
		},
	}
}

export function remove(session: Writer, table: YdbTable) {
	checkTable(table)
	return filtered(session, sql`DELETE FROM ${table}`)
}
