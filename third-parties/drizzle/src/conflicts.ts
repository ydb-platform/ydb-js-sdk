import { isSQLWrapper, sql } from 'drizzle-orm'
import type { YdbColumn } from './columns.js'
import { YdbTable } from './table.js'

export interface InsertValues {
	columns: YdbColumn[]
	cells: unknown[]
	generatedKey: boolean
}

type Key<T extends YdbTable> = {
	[K in keyof T['_']['columns']]: T['_']['columns'][K]['_']['isPrimaryKey'] extends true
		? T['_']['columns'][K]
		: never
}[keyof T['_']['columns']]

export type ConflictTarget<T extends YdbTable> = Key<T> | readonly Key<T>[]

function conflictKeys(table: YdbTable, input: InsertValues, options: { target: unknown }) {
	if (
		!options ||
		typeof options !== 'object' ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		!Object.hasOwn(options, 'target') ||
		Reflect.ownKeys(options).length !== 1
	) {
		throw new TypeError('Expected only the primary key target in onConflictDoNothing()')
	}
	let target = options.target
	let requested = Array.isArray(target) ? target : [target]
	let keys = table[YdbTable.PrimaryKey]?.columns
	if (
		!keys ||
		keys.length !== requested.length ||
		!keys.every((key) => requested.includes(key))
	) {
		throw new Error('Conflict target must be the full primary key of the inserted table')
	}
	for (let key of keys) {
		let position = input.columns.indexOf(key)
		if (position < 0 || input.generatedKey)
			throw new Error('Supply all primary key values explicitly for conflict handling')
		for (let i = position; i < input.cells.length; i += input.columns.length) {
			let value = input.cells[i]
			if (value === null || isSQLWrapper(value)) {
				throw new TypeError(
					'Conflict handling requires non-null literal primary key values'
				)
			}
		}
	}
	return keys
}

function inputRows({ columns, cells }: InsertValues) {
	let rows = []
	for (let i = 0; i < cells.length; i += columns.length) {
		let fields = columns.map(
			(column, j) => sql`${sql.param(cells[i + j], column)} AS ${sql.identifier(column.name)}`
		)
		rows.push(sql`AsStruct(${sql.join(fields, sql`, `)})`)
	}
	return sql`[${sql.join(rows, sql`, `)}]`
}

export function ignoreConflicts(
	table: YdbTable,
	input: InsertValues,
	options: { target: unknown }
) {
	let keys = conflictKeys(table, input, options)
	let rows = inputRows(input)
	let prefix = sql.empty()
	if (input.cells.length > input.columns.length) {
		// Check the encoded key tuples before the join, including keys already present in the table.
		prefix.append(sql`$conflict_rows = ${rows};\n`)
		let parts = keys.map((key) => sql`$r.${sql.identifier(key.name)}`)
		let unique = sql`ListUniq(ListMap($conflict_rows, ($r) -> (AsTuple(${sql.join(parts, sql`, `)}))))`
		rows = sql`Ensure($conflict_rows, ListLength(${unique}) = ListLength($conflict_rows), 'Duplicate conflict key')`
	}
	let conditions = keys.map((key) => {
		let name = sql.identifier(key.name)
		return sql`proposed.${name} = stored.${name}`
	})
	return sql`${prefix}INSERT INTO ${table} SELECT proposed.* FROM AS_TABLE(${rows}) AS proposed LEFT ONLY JOIN ${table} AS stored ON ${sql.join(conditions, sql` AND `)}`
}
