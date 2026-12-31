import type { Decimal } from '@ydbjs/value/decimal'
import { SQL, sql } from 'drizzle-orm'
import { YdbColumn } from './columns.js'
import { rowCount } from './count.js'
import { checkPredicate } from './dialect.js'

type Predicate = SQL | (YdbColumn & { dataType: 'boolean' })
type Numeric =
	| SQL
	| (YdbColumn & {
			dataType: `number ${string}` | `bigint ${string}` | 'string int64' | 'string uint64'
	  })
type DecimalColumn = YdbColumn & { _: { driverParam: Decimal } }

function argument(input: YdbColumn | SQL) {
	if (input instanceof SQL) checkPredicate(input)
	else if (input instanceof YdbColumn) checkPredicate(sql`${input}`)
	else throw new TypeError('Expected a YDB column or SQL expression')
	return input
}

function predicate(input: Predicate) {
	if (input instanceof YdbColumn && input.columnType !== 'Bool')
		throw new TypeError('Expected a Bool column for the aggregate condition')
	return argument(input)
}

function numeric(input: Numeric | DecimalColumn) {
	if (
		input instanceof YdbColumn &&
		!input.dataType.startsWith('number ') &&
		!input.dataType.startsWith('bigint ') &&
		input.dataType !== 'string int64' &&
		input.dataType !== 'string uint64' &&
		!input.columnType.startsWith('Decimal(')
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
