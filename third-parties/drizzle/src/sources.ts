import {
	type ColumnBaseConfig,
	type ColumnType,
	type DriverValueDecoder,
	SQL,
	Subquery,
	type Table,
	type UpdateColConfig,
	aliasedTable,
	aliasedTableSQL,
	entityKind,
	getTableColumns,
	isTableAlias,
	sql,
} from 'drizzle-orm'
import { YdbColumn, columnConfig } from './columns.js'
import {
	YdbIndexView,
	YdbTable,
	type YdbTableWithColumns,
	checkTable,
	tableSourceName,
} from './table.js'

type AliasedTable<T extends YdbTable, Name extends string> = YdbTableWithColumns<{
	name: Name
	schema: undefined
	dialect: 'ydb'
	isAlias: true
	columns: {
		[K in keyof T['_']['columns']]: YdbColumn<
			UpdateColConfig<T['_']['columns'][K]['_'], { tableName: Name }>
		>
	}
}>

function checkName(name: string) {
	if (typeof name !== 'string' || !name.length)
		throw new TypeError('Expected a non-empty source alias')
}

export function alias<T extends YdbTable, Name extends string>(
	table: T,
	name: Name
): AliasedTable<T, Name> {
	checkTable(table)
	checkName(name)
	return aliasedTable(table, name) as unknown as AliasedTable<T, Name>
}

type DerivedColumns<Name extends string, Row> = {
	[K in keyof Row]: YdbColumn<
		ColumnBaseConfig<ColumnType> & {
			tableName: Name
			data: Exclude<Row[K], null>
			notNull: null extends Row[K] ? false : true
		}
	>
}

export class YdbSubquery<
	Name extends string = string,
	Fields extends Record<string, YdbColumn> = Record<string, YdbColumn>,
> extends Subquery<Name, Fields> {
	static override readonly [entityKind] = 'YdbSubquery'
	declare _: Subquery<Name, Fields>['_'] & { requires: readonly YdbCTE[] }
}

export type YdbCTE = YdbSubquery & { _: { isWith: true } }
export type Derived<Name extends string, Row, With extends boolean> = YdbSubquery<
	Name,
	DerivedColumns<Name, Row>
> &
	DerivedColumns<Name, Row> & { _: { isWith: With } }

export type Relation = YdbTable | YdbSubquery
export type Source = Relation | YdbIndexView

export function sourceName(source: Relation) {
	return source instanceof YdbSubquery ? source._.alias : tableSourceName(source)
}

export function sourceFields(source: Relation) {
	return source instanceof YdbSubquery ? source._.selectedFields : getTableColumns(source)
}

export function relation(source: Source): Relation {
	if (source instanceof YdbIndexView) return source.table
	if (source instanceof YdbTable || source instanceof YdbSubquery) return source
	throw new TypeError('Expected a YDB table, index view or subquery')
}

function isNamed(source: YdbSubquery): source is YdbCTE {
	return source._.isWith
}

function binding(cte: YdbCTE) {
	// Keep named expressions distinct from the $p0, $p1, ... query parameters.
	return sql`$${sql.identifier('cte_' + cte._.alias)}`
}

export function sourceSQL(source: Source, requires: YdbCTE[]) {
	if (source instanceof YdbIndexView) return source.getSQL()
	if (source instanceof YdbSubquery) {
		if (!isNamed(source)) {
			requires.push(...source._.requires)
			return source
		}
		requires.push(source)
		return sql`${binding(source)} AS ${sql.identifier(source._.alias)}`
	}
	return isTableAlias(source) ? aliasedTableSQL(source) : source
}

export function bindCTEs(
	query: SQL,
	ctes: readonly YdbCTE[],
	requires: readonly YdbCTE[],
	resolve?: (expression: SQL, required: YdbCTE[]) => SQL
) {
	if (!ctes.length && !requires.length) return query
	let result = sql.empty()
	let declared = new Map<string, YdbCTE>()
	function checkBinding(cte: YdbCTE) {
		if (declared.get(cte._.alias) !== cte)
			throw new Error(`Missing with() binding for "${cte._.alias}"`)
	}
	for (let cte of ctes) {
		if (!(cte instanceof YdbSubquery) || !cte._.isWith)
			throw new TypeError('Expected a $with() source')
		if (declared.has(cte._.alias)) throw new Error(`Duplicate CTE "${cte._.alias}"`)
		let dependencies = [...cte._.requires]
		let body = resolve ? resolve(cte._.sql, dependencies) : cte._.sql
		dependencies.forEach(checkBinding)
		declared.set(cte._.alias, cte)
		result.append(sql`${binding(cte)} = ${body};\n`)
	}
	requires.forEach(checkBinding)
	return result.append(query)
}

function storage(column: YdbColumn) {
	switch (column.columnType) {
		case 'SmallSerial':
			return 'Int16'
		case 'Serial':
			return 'Int32'
		case 'BigSerial':
			return 'Int64'
		default:
			return column.columnType
	}
}

export function sameStorage(left: YdbColumn, right: YdbColumn) {
	return (
		storage(left) === storage(right) &&
		left.customCodec === right.customCodec &&
		left.vector?.type === right.vector?.type &&
		left.vector?.dimensions === right.vector?.dimensions
	)
}

export interface ProjectedField {
	key: string
	name: string
	field: YdbColumn | SQL | SQL.Aliased
	notNull: boolean
}

type Decoder = DriverValueDecoder<unknown, unknown>
let expressionDecoder = Symbol('expressionDecoder')

export function decoder(field: ProjectedField['field']): Decoder {
	let expression = field instanceof SQL.Aliased ? field.sql : field
	// SQL.mapWith stores its decoder on the expression, omitted from Drizzle's declarations.
	let origin =
		expression instanceof YdbColumn
			? expression
			: (expression as SQL & { decoder: Decoder }).decoder
	return (origin as Decoder & { [expressionDecoder]?: Decoder })[expressionDecoder] ?? origin
}

export function derived<Name extends string, Row, With extends boolean>(
	query: SQL,
	fields: ProjectedField[],
	requires: readonly YdbCTE[],
	sourceAlias: Name,
	withClause: With
): Derived<Name, Row, With> {
	checkName(sourceAlias)
	let columns: Record<string, YdbColumn> = Object.create(null)
	let source = new YdbSubquery(query, columns, sourceAlias, withClause)
	source._.requires = requires
	for (let { key, name, field, notNull } of fields) {
		if (key in source) throw new Error(`Reserved subquery field "${key}"`)
		// Drizzle's min/max carry the source column as their decoder. Predicates need its encoder too.
		let origin = decoder(field)
		let config =
			origin instanceof YdbColumn
				? columnConfig(origin.dataType, origin.columnType, name)
				: columnConfig('custom', 'YdbExpression', name)
		// Subquery implements the same column qualifier as Table in Drizzle's SQL renderer.
		let column = new YdbColumn(source as unknown as Table, { ...config, notNull })
		if (origin instanceof YdbColumn) {
			if (origin.vector) Object.defineProperty(column, 'vector', { value: origin.vector })
			if (origin.customCodec)
				Object.defineProperty(column, 'customCodec', { value: origin.customCodec })
			column.mapToDriverValue = origin.mapToDriverValue
			column.mapFromDriverValue = origin.mapFromDriverValue
		} else {
			// UNION must compare the original decoder even after repeated projections.
			Object.defineProperty(column, expressionDecoder, { value: origin })
			column.mapFromDriverValue = (value) => origin.mapFromDriverValue(value)
		}
		columns[key] = column
		Object.defineProperty(source, key, { value: column, enumerable: true })
	}
	return source as unknown as Derived<Name, Row, With>
}
