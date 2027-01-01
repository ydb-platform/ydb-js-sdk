import { Decimal, DecimalType } from '@ydbjs/value/decimal'
import { type YdbColumnBuilder, column } from './columns.js'

type DecimalMode = 'string' | 'bigint'

export type YdbDecimalConfig<M extends DecimalMode = 'string'> = M extends 'bigint'
	? { precision: number; scale: 0; mode: 'bigint' }
	: { precision: number; scale: number; mode?: 'string' }

type Options = YdbDecimalConfig<DecimalMode>

type DecimalBuilder<Mode> = Mode extends 'bigint'
	? YdbColumnBuilder<{ dataType: 'bigint'; data: bigint; driverParam: Decimal }>
	: YdbColumnBuilder<{ dataType: 'string numeric'; data: string; driverParam: Decimal }>

export function decimal<C extends Options>(config: C): DecimalBuilder<C['mode']>
export function decimal<C extends Options>(name: string, config: C): DecimalBuilder<C['mode']>
export function decimal(nameOrOptions: string | Options, options?: Options) {
	let name: string | undefined
	if (typeof nameOrOptions === 'string') name = nameOrOptions
	else if (options !== undefined) throw new TypeError('Expected a column name before options')
	else options = nameOrOptions
	if (!options) throw new TypeError('decimal() requires precision and scale')
	let type = new DecimalType(options.precision, options.scale)
	let sqlType = `Decimal(${type.precision},${type.scale})`
	if (options.mode === 'bigint') {
		if (type.scale !== 0) throw new RangeError('Decimal bigint mode requires scale 0')
		let limit = 10n ** BigInt(type.precision)
		return column(
			'bigint',
			sqlType,
			(value: bigint) => {
				if (typeof value !== 'bigint') throw new TypeError('Expected a bigint for Decimal')
				// The SDK also accepts integer wire codes for NaN and infinities.
				if (value <= -limit || value >= limit)
					throw new RangeError('Decimal value exceeds its precision')
				return new Decimal(value, type)
			},
			(value) => {
				if (typeof value !== 'string' || !/^-?\d+$/u.test(value))
					throw new TypeError('Expected a finite integer Decimal in bigint mode')
				return BigInt(value)
			}
		)(name)
	}
	if (options.mode !== undefined && options.mode !== 'string')
		throw new TypeError('Expected string or bigint mode for Decimal')
	return column('string numeric', sqlType, (value: string) => {
		if (typeof value !== 'string')
			throw new TypeError('Provide a decimal string to preserve precision')
		return new Decimal(value, type)
	})(name)
}
