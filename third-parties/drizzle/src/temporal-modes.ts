/// <reference lib="esnext.temporal" preserve="true" />

import { isDate } from 'node:util/types'
import * as value from '@ydbjs/value/primitive'
import { withMode } from './column-mode.js'
import { column } from './columns.js'

function exactDate(input: Date, unit: 'day' | 'second' | 'millisecond') {
	if (!isDate(input)) throw new TypeError('Expected a JavaScript Date')
	let ms = input.getTime()
	if (!Number.isFinite(ms)) throw new RangeError('Invalid JavaScript Date')
	if (unit === 'day' && ms % 86_400_000 !== 0) throw new RangeError('Expected midnight UTC')
	if (unit === 'second' && ms % 1000 !== 0) throw new RangeError('Expected whole seconds')
	return input
}

function instantAsDate(input: unknown) {
	let ns = (input as Temporal.Instant).epochNanoseconds
	// Experimental Temporal implementations truncate negative epochMilliseconds toward zero.
	return new Date(Number((ns < 0n ? ns - 999_999n : ns) / 1_000_000n))
}

function plainDate(input: string) {
	// PlainDate.from() would silently discard a time of day.
	if (typeof input !== 'string' || !/^(?:\d{4}|[+-]\d{6})-\d\d-\d\d$/u.test(input)) {
		throw new TypeError('Expected an ISO calendar date without a time')
	}
	return Temporal.PlainDate.from(input)
}

function instant(input: string) {
	// Temporal normalizes leap seconds, which would change the supplied instant.
	if (
		typeof input !== 'string' ||
		!/^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/iu.test(
			input
		)
	) {
		throw new TypeError('Expected an ISO timestamp with Z or an explicit UTC offset')
	}
	return Temporal.Instant.from(input)
}

function calendarColumn<P extends value.Date | value.Date32>(
	name: string,
	Type: new (input: Temporal.PlainDate | Date) => P
) {
	return withMode('temporal', {
		temporal: column('object date', name, (input: Temporal.PlainDate) => new Type(input)),
		date: column(
			'object date',
			name,
			(input: Date) => new Type(exactDate(input, 'day')),
			(input) =>
				new Date((input as Temporal.PlainDate).toZonedDateTime('UTC').epochMilliseconds)
		),
		string: column('string date', name, (input: string) => new Type(plainDate(input)), String),
	})
}

function instantColumn<
	P extends value.Datetime | value.Datetime64 | value.Timestamp | value.Timestamp64,
	Data extends 'string datetime' | 'string timestamp',
>(name: string, Type: new (input: Temporal.Instant | Date) => P, dataType: Data) {
	let unit: 'second' | 'millisecond' = dataType === 'string datetime' ? 'second' : 'millisecond'
	return withMode('temporal', {
		temporal: column('object', name, (input: Temporal.Instant) => new Type(input)),
		date: column(
			'object date',
			name,
			(input: Date) => new Type(exactDate(input, unit)),
			instantAsDate
		),
		string: column(dataType, name, (input: string) => new Type(instant(input)), String),
	})
}

export let date = calendarColumn('Date', value.Date)
export let date32 = calendarColumn('Date32', value.Date32)
export let datetime = instantColumn('Datetime', value.Datetime, 'string datetime')
export let datetime64 = instantColumn('Datetime64', value.Datetime64, 'string datetime')
export let timestamp = instantColumn('Timestamp', value.Timestamp, 'string timestamp')
export let timestamp64 = instantColumn('Timestamp64', value.Timestamp64, 'string timestamp')
