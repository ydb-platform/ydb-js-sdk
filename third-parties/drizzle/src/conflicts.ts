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

function record(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object') return false
	let prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

function conflictKeys(
	table: YdbTable,
	input: InsertValues,
	options: { target: unknown },
	updating: boolean
) {
	if (
		!record(options) ||
		!Object.hasOwn(options, 'target') ||
		(updating && !Object.hasOwn(options, 'set')) ||
		Reflect.ownKeys(options).length !== (updating ? 2 : 1)
	) {
		throw new TypeError(
			updating
				? 'Expected only target and set in onConflictDoUpdate()'
				: 'Expected only the primary key target in onConflictDoNothing()'
		)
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

function conflictSource(input: InsertValues, keys: readonly YdbColumn[]) {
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
	return { prefix, rows, on: sql.join(conditions, sql` AND `) }
}

export function ignoreConflicts(
	table: YdbTable,
	input: InsertValues,
	options: { target: unknown }
) {
	let keys = conflictKeys(table, input, options, false)
	let { prefix, rows, on } = conflictSource(input, keys)
	return sql`${prefix}INSERT INTO ${table} SELECT proposed.* FROM AS_TABLE(${rows}) AS proposed LEFT ONLY JOIN ${table} AS stored ON ${on}`
}

export function updateConflicts(
	table: YdbTable,
	input: InsertValues,
	options: { target: unknown; set: unknown },
	collect: (set: Record<string, unknown>) => InsertValues
) {
	let keys = conflictKeys(table, input, options, true)
	let set = options.set
	if (!record(set)) throw new TypeError('Expected a set object in onConflictDoUpdate()')
	let changes = collect(set)
	let assignments = new Map<YdbColumn, unknown>()
	for (let [index, column] of changes.columns.entries()) {
		let value = changes.cells[index]
		if (isSQLWrapper(value))
			throw new TypeError('Expected literal values in onConflictDoUpdate() set')
		assignments.set(column, value)
	}

	let { prefix, rows, on } = conflictSource(input, keys)
	// Every proposed key is non-null, so this test distinguishes a missing row
	// from an existing row whose nullable fields happen to be NULL.
	let missing = sql`stored.${sql.identifier(keys[0]!.name)} IS NULL`
	let proposed = new Set(input.columns)
	let columns = new Set([...input.columns, ...changes.columns])
	let fields = Array.from(columns, (column) => {
		let name = sql.identifier(column.name)
		if (column.primary) return sql`proposed.${name} AS ${name}`
		if (!proposed.has(column) && column.hasDefault) {
			throw new Error(
				`Supply "${column.name}" in values() to use it in set with a server default`
			)
		}
		let initial = proposed.has(column) ? sql`proposed.${name}` : sql`NULL`
		let updated = assignments.has(column)
			? sql.param(assignments.get(column), column)
			: sql`stored.${name}`
		let value = sql`IF(${missing}, ${initial}, ${updated})`
		if (column.notNull) value = sql`Unwrap(${value})`
		return sql`${value} AS ${name}`
	})
	return sql`${prefix}UPSERT INTO ${table} SELECT ${sql.join(fields, sql`, `)} FROM AS_TABLE(${rows}) AS proposed LEFT JOIN ${table} AS stored ON ${on}`
}
