import type { Decimal } from '@ydbjs/value/decimal'
import { Double, Uint32 } from '@ydbjs/value/primitive'
import { type GetColumnData, SQL, and, isNoop, isNotNull, sql } from 'drizzle-orm'
import { YdbColumn } from './columns.js'
import { rowCount } from './count.js'
import { checkPredicate } from './dialect.js'
import { ListDecoder, type MemberDecoders } from './list-decoder.js'
import { decoder } from './sources.js'

type Field = YdbColumn | SQL
type ColumnOf<T> = YdbColumn & { _: { data: T } }
type Predicate = SQL | ColumnOf<boolean>
type Numeric =
	| SQL
	| ColumnOf<number | bigint>
	| (YdbColumn & { dataType: 'string int64' | 'string uint64' })
type DecimalColumn = YdbColumn & { _: { driverParam: Decimal } }

function argument(input: Field) {
	if (input instanceof SQL) checkPredicate(input)
	else if (input instanceof YdbColumn) checkPredicate(sql`${input}`)
	else throw new TypeError('Expected a YDB column or SQL expression')
	return input
}

function predicate(input: Predicate) {
	if (
		input instanceof YdbColumn &&
		input.columnType !== 'Bool' &&
		input.columnType !== 'YdbExpression'
	)
		throw new TypeError('Expected a Bool column for the aggregate condition')
	return argument(input)
}

function numeric(input: Numeric | DecimalColumn) {
	if (
		input instanceof YdbColumn &&
		input.columnType !== 'YdbExpression' &&
		!input.columnType.startsWith('Decimal(') &&
		!/^(?:(?:Int|Uint)(?:8|16|32|64)|Float|Double|(?:Small|Big)?Serial)$/u.test(
			input.columnType
		)
	)
		throw new TypeError('Expected a numeric YDB column')
	return argument(input)
}

/** Count true predicates. A NULL predicate contributes zero. */
export function countIf(condition: Predicate): SQL<number> {
	return sql`COUNT_IF(${predicate(condition)})`.mapWith(rowCount)
}

/** Like Drizzle sum(), return a string or null when no non-null value matched. */
export function sumIf(value: Numeric | DecimalColumn, condition: Predicate): SQL<string | null> {
	return sql`SUM_IF(${numeric(value)}, ${predicate(condition)})`.mapWith(String)
}

type ListInput = Field | Record<string, Field>
type Member<T> = T extends YdbColumn ? GetColumnData<T> : T extends SQL<infer V> ? V : never
type ListItem<T> = T extends YdbColumn
	? T['_']['data']
	: T extends SQL<infer V>
		? Exclude<V, null>
		: { [K in keyof T]: Member<T[K]> }

type ListAggregate<T> = SQL<T[]> & {
	filter(condition: Predicate): SQL<T[]>
}

function listSize(limit: number) {
	if (!Number.isInteger(limit) || limit < 1 || limit > 0xffff_ffff)
		throw new RangeError('Expected a positive Uint32 aggregate limit')
	return new Uint32(limit)
}

function scalarItem(input: Field) {
	let value = argument(input)
	let codec = decoder(input)
	if (isNoop(codec.mapFromDriverValue)) return { value }
	return { value, decode: new ListDecoder(codec) }
}

function listValue(input: ListInput) {
	if (input instanceof YdbColumn || input instanceof SQL) return scalarItem(input)

	if (
		!input ||
		typeof input !== 'object' ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	)
		throw new TypeError('Expected a column, SQL expression or field map for list aggregation')

	let required: SQL[] = []
	let members: MemberDecoders = new Map()
	let fields = Object.entries(input).map(([key, field]) => {
		if (!key) throw new TypeError('Expected a non-empty aggregate field name')
		argument(field)
		if (field instanceof YdbColumn && field.notNull) required.push(isNotNull(field))
		let codec = decoder(field)
		if (!isNoop(codec.mapFromDriverValue)) members.set(key, codec)
		return sql`${field} AS ${sql.identifier(key)}`
	})
	if (!fields.length) throw new TypeError('Expected at least one aggregate field')
	let value = sql`AsStruct(${sql.join(fields, sql`, `)})`
	// An outer join can null out required columns without making AsStruct itself NULL.
	if (required.length) value = sql`IF(${and(...required)}, ${value}, NULL)`
	if (!members.size) return { value }
	return { value, decode: new ListDecoder(members) }
}

function collect<T extends ListInput>(
	name: SQL,
	input: T,
	limit?: number
): ListAggregate<ListItem<T>> {
	let { value, decode } = listValue(input)
	let size = limit === undefined ? sql.empty() : sql`, ${listSize(limit)}`

	function build(item: Field) {
		let result = sql<ListItem<T>[]>`${name}(${item}${size})`
		if (decode) result.mapWith(decode)
		return result
	}

	return Object.assign(build(value), {
		filter(condition: Predicate) {
			return build(sql`IF(${predicate(condition)}, ${value}, NULL)`)
		},
	})
}

/** Collect non-null values in unspecified order. Skip objects missing a required column after a join. */
export function aggregateList<T extends ListInput>(
	input: T,
	limit?: number
): ListAggregate<ListItem<T>> {
	return collect(sql`AGGREGATE_LIST`, input, limit)
}

/** Deduplicate before decoding. As in aggregateList(), objects missing a required column are skipped. */
export function aggregateListDistinct<T extends ListInput>(
	input: T,
	limit?: number
): ListAggregate<ListItem<T>> {
	return collect(sql`AGGREGATE_LIST_DISTINCT`, input, limit)
}

function by<T extends Field>(name: SQL, value: T, key: Field) {
	let result = sql<Member<T> | null>`${name}(${argument(value)}, ${argument(key)})`
	result.mapWith(decoder(value))
	return result
}

/** Return one value at the smallest non-null key. Ties are arbitrary. */
export function minBy<T extends Field>(value: T, key: Field) {
	return by(sql`MIN_BY`, value, key)
}

/** Return one value at the largest non-null key. Ties are arbitrary. */
export function maxBy<T extends Field>(value: T, key: Field) {
	return by(sql`MAX_BY`, value, key)
}

/** Keep up to limit largest non-null values, including duplicates. */
export function top<T extends Field>(input: T, limit: number) {
	let { value, decode } = scalarItem(input)
	let result = sql<ListItem<T>[]>`TOP(${value}, ${listSize(limit)})`
	if (decode) result.mapWith(decode)
	return result
}

/** Approximate a quantile in [0, 1] using YDB's double-precision t-digest. */
export function percentile<T extends Numeric>(
	value: T extends DecimalColumn ? never : T,
	fraction: number
) {
	if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1)
		throw new RangeError('Expected a percentile between 0 and 1')
	if (value instanceof YdbColumn && value.columnType.startsWith('Decimal('))
		throw new TypeError('PERCENTILE requires an explicit conversion from Decimal')
	return sql<number | null>`PERCENTILE(${numeric(value)}, ${new Double(fraction)})`
}
