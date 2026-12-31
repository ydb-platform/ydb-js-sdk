import { isPromise } from 'node:util/types'
import {
	type GetColumnData,
	Param,
	QueryPromise,
	SQL,
	type SQLChunk,
	ValueRows,
	entityKind,
	getColumnTable,
	getTableColumns,
	getTableName,
	sql,
} from 'drizzle-orm'
import { YdbColumn, type YdbTable, getTableConfig } from './core.js'
import {
	type ConflictTarget,
	type InsertValues,
	ignoreConflicts,
	updateConflicts,
} from './conflicts.js'
import { checkPredicate, checkTable, compile } from './dialect.js'
import { type Operand, YdbSelect, withQueries } from './select.js'
import {
	type Source,
	type YdbCTE,
	YdbSubquery,
	bindCTEs,
	decoder,
	relation,
	sameStorage,
	sourceSQL,
} from './sources.js'
import type { ExecuteOptions, Session } from './session.js'

type Writer = Pick<Session, 'run' | 'execute'>
let commands = {
	insert: sql`INSERT INTO`,
	upsert: sql`UPSERT INTO`,
	replace: sql`REPLACE INTO`,
}
type InsertMode = keyof typeof commands
type WriteMode = InsertMode | 'update' | 'conflict'
type Values<Model> = { [K in keyof Model]: Model[K] | SQL }
type UpsertModel<T extends YdbTable> = T['$inferInsert'] & {
	[
		K in keyof T['_']['columns'] as T['_']['columns'][K]['_'] extends
			| { isPrimaryKey: true }
			| { hasRuntimeDefault: true }
			? K
			: never
	]: GetColumnData<T['_']['columns'][K]>
}
type WriteModel<T extends YdbTable, M extends InsertMode> = M extends 'replace'
	? T['$inferSelect']
	: M extends 'upsert'
		? UpsertModel<T>
		: T['$inferInsert']
type InsertRow<T extends YdbTable, M extends InsertMode> = Values<WriteModel<T, M>>

// A client callback cannot run once per source row in a server-side write.
type SelectedRow<T extends YdbTable, M extends InsertMode> = WriteModel<T, M> & {
	[
		K in keyof T['_']['columns'] as T['_']['columns'][K]['_'] extends {
			hasLiteralDefault: true
		}
			? never
			: T['_']['columns'][K]['_'] extends {
						hasRuntimeDefault: true
				  }
				? K
				: never
	]: GetColumnData<T['_']['columns'][K]>
}
type SourceQuery<T extends YdbTable, R> = Operand<R> &
	Record<Exclude<keyof R, keyof T['_']['columns']>, never>

export interface InsertBuilder<T extends YdbTable, M extends InsertMode> {
	values(
		input: InsertRow<T, M> | readonly InsertRow<T, M>[]
	): M extends 'insert' ? InsertMutation<T> : Mutation<T>
	select<R extends SelectedRow<T, M>>(
		input: SourceQuery<T, R> | ((qb: ReturnType<typeof withQueries>) => SourceQuery<T, R>)
	): Mutation<T>
}

type UpdateColumn<C extends YdbColumn> = YdbColumn & {
	readonly _: { data: C['_']['data'] } & (C['_']['notNull'] extends true ? { notNull: true } : {})
}

type Assignments<T extends YdbTable, Expressions extends boolean> = {
	[K in keyof T['_']['columns']]?: T['_']['columns'][K]['_']['isPrimaryKey'] extends true
		? never
		: | GetColumnData<T['_']['columns'][K]>
			| (Expressions extends true ? UpdateColumn<T['_']['columns'][K]> | SQL : never)
			| undefined
}

export type UpdateSet<T extends YdbTable> = Assignments<T, true>

type ReturnedFields<T extends YdbTable> = Record<
	string,
	T['_']['columns'][keyof T['_']['columns'] & string]
>

export class ReturningMutation<Row> extends QueryPromise<Row[]> {
	static override readonly [entityKind] = 'YdbReturningMutation'
	#session: Writer
	#query: SQL
	#fields: [string, YdbColumn][]

	constructor(session: Writer, query: SQL, fields: [string, YdbColumn][]) {
		super()
		this.#session = session
		this.#query = query
		this.#fields = fields
	}

	toSQL() {
		return compile(this.#query)
	}

	override async execute(options?: ExecuteOptions): Promise<Row[]> {
		let rows = await this.#session.execute(this.#query, options)
		return rows.map((row) => {
			let result: Record<string, unknown> = Object.create(null)
			for (let [key, column] of this.#fields) {
				let value = row[column.name]
				result[key] = value === null ? null : column.mapFromDriverValue(value)
			}
			return result as Row
		})
	}
}

export class Mutation<T extends YdbTable = YdbTable> extends QueryPromise<void> {
	static override readonly [entityKind]: string = 'YdbMutation'
	#session: Writer
	#table: T
	#query: SQL

	constructor(session: Writer, table: T, query: SQL) {
		super()
		this.#session = session
		this.#table = table
		this.#query = query
	}

	protected withStatement(build: (table: T) => SQL) {
		return new Mutation(this.#session, this.#table, build(this.#table))
	}

	returning(): ReturningMutation<T['$inferSelect']>
	returning<Fields extends ReturnedFields<T>>(
		fields: keyof Fields extends never ? never : Fields
	): ReturningMutation<{ [K in keyof Fields]: GetColumnData<Fields[K]> }>
	returning(
		fields: Record<string, YdbColumn> = getTableColumns(this.#table)
	): ReturningMutation<unknown> {
		if (!fields || typeof fields !== 'object' || Array.isArray(fields))
			throw new TypeError('Expected an object of columns in returning()')
		let entries = Object.entries(fields)
		if (!entries.length) throw new Error('returning() requires at least one column')
		let selected = new Set<YdbColumn>()
		for (let [key, field] of entries) {
			if (
				!(field instanceof YdbColumn) ||
				field.isAlias ||
				getColumnTable(field) !== this.#table
			) {
				throw new TypeError(
					`Expected an original target table column for "${key}" in returning()`
				)
			}
			selected.add(field)
		}
		// YQL RETURNING accepts each unqualified column only once. Apply aliases in the row mapper.
		let names = sql.join(
			Array.from(selected, (field) => sql.identifier(field.name)),
			sql`, `
		)
		return new ReturningMutation(this.#session, sql`${this.#query} RETURNING ${names}`, entries)
	}

	toSQL() {
		return compile(this.#query)
	}

	override execute(options?: ExecuteOptions) {
		return this.#session.run(this.#query, options)
	}
}

export class InsertMutation<T extends YdbTable> extends Mutation<T> {
	static override readonly [entityKind] = 'YdbInsertMutation'
	#input: InsertValues
	#ctes: readonly YdbCTE[]

	constructor(
		session: Writer,
		table: T,
		query: SQL,
		input: InsertValues,
		ctes: readonly YdbCTE[]
	) {
		super(session, table, bindWrite(query, ctes))
		this.#ctes = ctes
		this.#input = input
	}

	/** Skip existing primary keys. Conflicts on other unique indexes still fail. */
	onConflictDoNothing(options: { target: ConflictTarget<T> }): Mutation<T> {
		return this.withStatement((table) =>
			bindWrite(ignoreConflicts(table, this.#input, options), this.#ctes)
		)
	}

	/** Insert new rows unchanged and apply the literal patch only to matching keys. */
	onConflictDoUpdate(options: {
		target: ConflictTarget<T>
		set: Assignments<T, false>
	}): Mutation<T> {
		return this.withStatement((table) =>
			bindWrite(
				updateConflicts(table, this.#input, options, (set) =>
					collect(table, [set], 'conflict')
				),
				this.#ctes
			)
		)
	}
}

function omitted(field: YdbColumn, mode: WriteMode, key: string) {
	if (mode === 'conflict') return undefined
	if (mode === 'update') return field.onUpdateFn
	if (mode === 'insert') {
		if (field.defaultFn) return field.defaultFn
		if (field.default === undefined && field.onUpdateFn) return field.onUpdateFn
	}
	// A client-generated value in UPSERT would also overwrite an existing row.
	if (mode === 'upsert' && (field.defaultFn || field.onUpdateFn)) {
		throw new Error(
			`Supply an explicit value for "${key}" in upsert or use insert() or update()`
		)
	}
	if (
		mode === 'replace' ||
		(mode === 'upsert' && field.primary) ||
		(!field.hasDefault && (field.notNull || field.primary))
	) {
		throw new Error(`Missing value for column "${key}" in ${mode}`)
	}
	return undefined
}

function collect(table: YdbTable, rows: readonly Record<string, unknown>[], mode: WriteMode) {
	checkTable(table)
	if (!rows.length) throw new Error('Expected at least one row')
	let schema = getTableColumns(table)
	let fields = Object.entries(schema)
	let columns: YdbColumn[] = []
	let cells: unknown[] = []
	let generatedKey = false
	let pending: Array<{ index: number; generate: () => unknown }> | undefined
	for (let [index, row] of rows.entries()) {
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			throw new TypeError('Expected a row object')
		}
		let supplied = Object.keys(row)
		for (let key of supplied) {
			if (!Object.hasOwn(schema, key)) throw new Error(`Unknown column "${key}"`)
		}
		let position = 0
		for (let [key, column] of fields) {
			let own = Object.hasOwn(row, key)
			let value = own ? row[key] : undefined
			if (value === undefined) {
				let generate = omitted(column, mode, key)
				if (!own && key in row && Object.getPrototypeOf(row) !== Object.prototype)
					throw new TypeError(`Use a plain object with "${key}" as an own property`)
				if (!generate) continue
				if (column.primary) generatedKey = true
				pending ??= []
				pending.push({ index: cells.length, generate })
			}
			if (value === null && column.notNull) throw new Error(`Column "${key}" cannot be null`)
			if ((mode === 'update' || mode === 'conflict') && column.primary) {
				throw new Error(`Cannot update primary key column "${key}"`)
			}
			if (index === 0) columns.push(column)
			if (columns[position++] !== column)
				throw new Error('All rows must specify the same columns')
			cells.push(value)
		}
		if (position !== columns.length) throw new Error('All rows must specify the same columns')
		if (!supplied.length && (mode === 'insert' || mode === 'update')) {
			let prototype = Object.getPrototypeOf(row)
			if (prototype !== Object.prototype && prototype !== null)
				throw new TypeError(`Use a plain object for a default-only ${mode}`)
		}
	}
	if (!columns.length && (mode !== 'insert' || !fields.some(([, field]) => field.hasDefault)))
		throw new Error(`No values provided for ${mode}`)
	// Validate the full batch first. The same generated values are used by toSQL() and all session attempts.
	if (pending) {
		for (let { index, generate } of pending) {
			let field = columns[index % columns.length]!
			let value = generate()
			if (isPromise(value)) {
				// The synchronous builder cannot return the invalid promise to its caller.
				void value.catch(() => {})
				throw new TypeError(`Expected a synchronous value for "${field.name}"`)
			}
			if (value === undefined || (value === null && field.notNull))
				throw new TypeError(`Invalid generated value for "${field.name}"`)
			cells[index] = value
		}
	}
	return { columns, cells, generatedKey }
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

// Drizzle renders a WITH reference as a table name. Resolve every nested reference
// before rendering, even without with(), or a physical table could shadow the CTE.
function resolveWrite(query: SQL, required: YdbCTE[]): SQL {
	function resolve(part: SQLChunk): SQLChunk {
		if (part instanceof YdbSelect) {
			let nested = YdbSelect.writeSource(part)
			if (nested.ctes.length) throw new Error('Declare named expressions on the outer write')
			required.push(...nested.requires)
			return sql`(${resolveWrite(nested.query, required)})`
		}
		if (part instanceof YdbSubquery) {
			if (part._.isWith) return sourceSQL(part, required)
			let body = resolveWrite(part._.sql, required)
			return body === part._.sql ? part : sql`(${body}) AS ${sql.identifier(part._.alias)}`
		}
		if (part instanceof SQL) return resolveWrite(part, required)
		if (part instanceof Param && part.value instanceof SQL)
			return resolveWrite(part.value, required)
		if (part instanceof ValueRows) {
			let cells = rewrite(part.cells, (cell) =>
				cell instanceof SQL ? resolveWrite(cell, required) : cell
			)
			return cells === part.cells ? part : new ValueRows(cells, part.encoders)
		}
		if (Array.isArray(part)) return rewrite(part, resolve)
		return part
	}
	let chunks = rewrite(query.queryChunks, resolve)
	return chunks === query.queryChunks ? query : new SQL(chunks)
}

function bindWrite(query: SQL, ctes: readonly YdbCTE[], required: YdbCTE[] = []) {
	return bindCTEs(resolveWrite(query, required), ctes, required, resolveWrite)
}

export function insert<T extends YdbTable, M extends InsertMode>(
	session: Writer & Pick<Session, 'all'>,
	table: T,
	mode: M,
	ctes?: readonly YdbCTE[]
): InsertBuilder<T, M>
export function insert<T extends YdbTable>(
	session: Writer & Pick<Session, 'all'>,
	table: T,
	mode: InsertMode,
	ctes: readonly YdbCTE[] = []
): InsertBuilder<T, InsertMode> {
	return {
		select(input) {
			checkTable(table)
			let source = typeof input === 'function' ? input(withQueries(session, [])) : input
			let { query, projected, requires, ctes: local } = YdbSelect.writeSource(source)
			let schema = getTableColumns(table)
			let keys = new Set<string>()
			let fields = projected.map(({ key, name, field }) => {
				if (!Object.hasOwn(schema, key)) throw new Error(`Unknown target column "${key}"`)
				let target = schema[key]!
				let origin = decoder(field)
				if (
					origin instanceof YdbColumn &&
					origin.columnType !== 'YdbExpression' &&
					!sameStorage(origin, target)
				)
					throw new TypeError(`Incompatible YDB storage type for "${key}"`)
				keys.add(key)
				return sql`src.${sql.identifier(name)} AS ${sql.identifier(target.name)}`
			})
			for (let [key, field] of Object.entries(schema)) {
				if (keys.has(key)) continue
				if (omitted(field, mode, key))
					throw new Error(`Select an explicit value for client-generated column "${key}"`)
			}
			let write = sql`${commands[mode]} ${table} SELECT ${sql.join(fields, sql`, `)} FROM (${query}) AS src`
			return new Mutation(session, table, bindWrite(write, [...ctes, ...local], requires))
		},
		values(input) {
			let rows = Array.isArray(input) ? input : [input]
			let inputRows = collect(table, rows, mode)
			let { columns, cells } = inputRows
			if (!columns.length) {
				// YQL does not implement DEFAULT VALUES. Each empty struct supplies one input row.
				let inputs = sql.raw('AsStruct()' + ', AsStruct()'.repeat(rows.length - 1))
				return new InsertMutation(
					session,
					table,
					sql`INSERT INTO ${table} SELECT * FROM AS_TABLE([${inputs}])`,
					inputRows,
					ctes
				)
			}
			let names = sql.join(
				columns.map((column) => sql.identifier(column.name)),
				sql`, `
			)
			let values = new ValueRows(cells, columns)
			let statement = sql`${commands[mode]} ${table} (${names}) VALUES ${values}`
			return mode === 'insert'
				? new InsertMutation(session, table, statement, inputRows, ctes)
				: new Mutation(session, table, bindWrite(statement, ctes))
		},
	}
}

function filtered<T extends YdbTable>(
	session: Writer,
	table: T,
	ctes: readonly YdbCTE[],
	statement: (condition: SQL, required: YdbCTE[]) => SQL
) {
	return {
		// Awaiting a builder without a predicate must not silently succeed.
		then(): never {
			throw new Error('Call where() before executing an update or delete')
		},
		where(condition: SQL | undefined) {
			if (!(condition instanceof SQL))
				throw new TypeError('Expected a SQL condition in where()')
			checkPredicate(condition)
			let required: YdbCTE[] = []
			let query = statement(condition, required)
			return new Mutation(session, table, bindWrite(query, ctes, required))
		},
	}
}

function updateFrom(
	table: YdbTable,
	columns: YdbColumn[],
	values: SQL[],
	source: Source,
	condition: SQL,
	required: YdbCTE[]
) {
	let key = getTableConfig(table).primaryKeys[0]
	if (!key) throw new Error('UPDATE FROM requires a declared primary key')
	let from = relation(source)
	if ((from instanceof YdbSubquery ? from._.alias : getTableName(from)) === getTableName(table))
		throw new Error('Use an alias for a self-join in UPDATE FROM')
	let keys = key.columns
	let output = keys.map(
		(field, i) => sql`s.${sql.identifier('k' + i)} AS ${sql.identifier(field.name)}`
	)
	for (let [i, field] of columns.entries())
		output.push(sql`s.v.${sql.raw(String(i))} AS ${sql.identifier(field.name)}`)
	let groups = keys.map((field, i) => sql`${field} AS ${sql.identifier('k' + i)}`)
	// YDB may pick one of several inputs per key. Fail the statement before any update can commit.
	let tuple = sql`Ensure(Unwrap(SOME(AsTuple(${sql.join(values, sql`, `)}))), COUNT(*) = 1ul, 'Multiple source rows for one UPDATE key')`
	let matched = sql`SELECT ${sql.join(groups, sql`, `)}, ${tuple} AS v FROM ${table} INNER JOIN ${sourceSQL(source, required)} ON ${condition} GROUP BY ${sql.join([...keys], sql`, `)}`
	return sql`UPDATE ${table} ON SELECT ${sql.join(output, sql`, `)} FROM (${matched}) AS s`
}

export function update<T extends YdbTable>(
	session: Writer,
	table: T,
	ctes: readonly YdbCTE[] = []
) {
	return {
		set(values: UpdateSet<T>) {
			let { columns, cells } = collect(table, [values], 'update')
			function assignments(source?: Source) {
				return columns.map((target, i) => {
					let value = cells[i]
					if (value instanceof SQL) {
						checkPredicate(value)
						return value
					}
					if (!(value instanceof YdbColumn)) return sql`${sql.param(value, target)}`
					let owner = getColumnTable(value)
					if (
						value.isAlias ||
						(owner !== table && (!source || owner !== relation(source)))
					)
						throw new Error(
							`Column "${value.name}" must belong to the update target or FROM source`
						)
					if (value.columnType !== 'YdbExpression' && !sameStorage(value, target))
						throw new TypeError(`Incompatible YDB storage type for "${target.name}"`)
					return sql`${value}`
				})
			}
			return {
				...filtered(session, table, ctes, (condition) => {
					let fields = assignments().map(
						(value, i) => sql`${sql.identifier(columns[i]!.name)} = ${value}`
					)
					return sql`UPDATE ${table} SET ${sql.join(fields, sql`, `)} WHERE ${condition}`
				}),
				/** WHERE is the YQL equijoin condition. Each target key must match at most one source row. */
				from(source: Source) {
					relation(source)
					return filtered(session, table, ctes, (condition, required) =>
						updateFrom(table, columns, assignments(source), source, condition, required)
					)
				},
			}
		},
	}
}

export function remove<T extends YdbTable>(
	session: Writer,
	table: T,
	ctes: readonly YdbCTE[] = []
) {
	checkTable(table)
	return filtered(
		session,
		table,
		ctes,
		(condition) => sql`DELETE FROM ${table} WHERE ${condition}`
	)
}
