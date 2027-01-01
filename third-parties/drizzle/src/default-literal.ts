import { toJs } from '@ydbjs/value'
import { Decimal } from '@ydbjs/value/decimal'
import { Primitive, Uuid } from '@ydbjs/value/primitive'
import type { YdbColumn } from './columns.js'

function escapeBytes(bytes: Uint8Array) {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
		.toString('hex')
		.replace(/../gu, '\\x$&')
}

export function quote(text: string) {
	if (!text.isWellFormed())
		throw new TypeError('Expected well-formed Unicode in a YQL string literal')
	// Drizzle splits migration files at the breakpoint marker even inside literals.
	let escaped = text.replace(/[\p{Cc}\p{Zl}\p{Zp}"\\]|-(?=-> statement-breakpoint)/gu, (ch) =>
		escapeBytes(Buffer.from(ch))
	)
	return '"' + escaped + '"'
}

function checkFinite(field: YdbColumn, value: unknown) {
	if (typeof value === 'number' && !Number.isFinite(value)) {
		throw new RangeError(`Expected a finite DEFAULT for "${field.name}"`)
	}
}

export function defaultLiteral(field: YdbColumn): string {
	checkFinite(field, field.default)
	let encoded = field.mapToDriverValue(field.default)
	if (encoded instanceof Decimal) {
		let { precision, scale } = encoded.type
		return `Decimal(${quote(encoded.toString())}, ${precision}, ${scale})`
	}
	if (!(encoded instanceof Primitive)) throw new TypeError('Unsupported DEFAULT value')

	let type = field.getSQLType()
	let value = encoded.value
	if (field.customCodec) checkFinite(field, value)
	if (encoded instanceof Uuid) return `Uuid(${quote(encoded.toString())})`
	if (type === 'Bool' && typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
	if ((type === 'String' || type === 'Yson') && value instanceof Uint8Array) {
		return `${type}("${escapeBytes(value)}")`
	}
	if (
		/^(?:(?:Int|Uint)(?:8|16|32|64)|Float|Double|Utf8|Json|JsonDocument|DyNumber)$/u.test(type)
	) {
		let literal = type === 'Float' && typeof value === 'number' ? Math.fround(value) : value
		return `${type}(${quote(Object.is(literal, -0) ? '-0' : String(literal))})`
	}
	if (/^(?:Date(?:32)?|(?:Datetime|Timestamp|Interval)(?:64)?)$/u.test(type)) {
		// Temporal uses astronomical years, while YQL has no year zero.
		let iso = String(toJs(encoded)).replace(
			/^(0000|-\d{6})-/u,
			(_, year) => Number(year) - 1 + '-'
		)
		return `${type}(${quote(iso)})`
	}
	throw new TypeError(`Unsupported YDB DEFAULT type "${type}"`)
}
