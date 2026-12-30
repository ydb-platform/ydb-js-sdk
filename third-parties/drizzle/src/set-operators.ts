import { type DriverValueDecoder, type SQL, isNoop, sql } from 'drizzle-orm'
import { YdbColumn } from './columns.js'
import { type ProjectedField, decoder } from './sources.js'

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

function compatible(
	left: DriverValueDecoder<unknown, unknown>,
	right: DriverValueDecoder<unknown, unknown>
) {
	if (!(left instanceof YdbColumn && right instanceof YdbColumn)) {
		return (
			left.mapFromDriverValue === right.mapFromDriverValue ||
			(isNoop(left.mapFromDriverValue) && isNoop(right.mapFromDriverValue))
		)
	}
	return (
		storage(left) === storage(right) &&
		left.dataType === right.dataType &&
		isNoop(left.mapFromDriverValue) === isNoop(right.mapFromDriverValue) &&
		left.vector?.type === right.vector?.type &&
		left.vector?.dimensions === right.vector?.dimensions
	)
}

interface Branch {
	query: SQL
	projected: ProjectedField[]
}

export function combine(left: Branch, right: Branch, all: boolean) {
	let fields = left.projected
	if (fields.length !== right.projected.length)
		throw new Error('UNION requires the same number of fields')
	for (let [i, { key, field }] of fields.entries()) {
		let other = right.projected[i]!
		if (key !== other.key)
			throw new Error('UNION requires matching field keys in the same order')
		if (!compatible(decoder(field), decoder(other.field)))
			throw new TypeError(`Incompatible column types or modes for UNION field "${key}"`)
	}
	// YQL combines by name. Match the first branch's physical aliases before combining rows.
	let second = right.query
	if (fields.some((field, i) => field.name !== right.projected[i]!.name)) {
		let aligned = fields.map(
			({ name }, i) =>
				sql`${sql.identifier(right.projected[i]!.name)} AS ${sql.identifier(name)}`
		)
		second = sql`SELECT ${sql.join(aligned, sql`, `)} FROM (${second}) AS rhs`
	}
	let names = sql.join(
		fields.map(({ name }) => sql.identifier(name)),
		sql`, `
	)
	let op = all ? sql`UNION ALL` : sql`UNION`
	// Keep branch-local ORDER BY and LIMIT inside the parentheses and page the result outside.
	return sql`SELECT ${names} FROM ((${left.query}) ${op} (${second})) AS combined`
}
