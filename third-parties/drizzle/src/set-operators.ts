import { type DriverValueDecoder, type SQL, isNoop, sql } from 'drizzle-orm'
import { YdbColumn } from './columns.js'
import { ListDecoder } from './list-decoder.js'
import { type ProjectedField, decoder, sameStorage } from './sources.js'

function compatible(
	left: DriverValueDecoder<unknown, unknown>,
	right: DriverValueDecoder<unknown, unknown>
): boolean {
	if (left instanceof ListDecoder)
		return right instanceof ListDecoder && left.compatible(right, compatible)
	if (right instanceof ListDecoder) return false

	if (!(left instanceof YdbColumn && right instanceof YdbColumn)) {
		return (
			left.mapFromDriverValue === right.mapFromDriverValue ||
			Boolean(isNoop(left.mapFromDriverValue) && isNoop(right.mapFromDriverValue))
		)
	}
	return (
		sameStorage(left, right) &&
		left.dataType === right.dataType &&
		isNoop(left.mapFromDriverValue) === isNoop(right.mapFromDriverValue)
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
