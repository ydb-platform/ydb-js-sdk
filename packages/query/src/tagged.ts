import type { Value } from '@ydbjs/value'
import { typeToString } from '@ydbjs/value/print'
import type { StatementOptions } from './client.js'
import { taggedRows } from './wire.js'

export type TaggedResultTypes = any[]
export type DefaultResultTypes = unknown[]
export type ValueRows<_T extends TaggedResultTypes> = [unknown][]
export type Parameter = Value

export function bindValue(value: Parameter): Value {
	return value
}

export function taggedOptions(options: StatementOptions): StatementOptions {
	return Object.assign(options, { [taggedRows]: true })
}

export function taggedText(text: string, parameters: Record<string, Value>): string {
	for (let [name, value] of Object.entries(parameters)) {
		text = 'DECLARE ' + name + ' AS ' + typeToString(value.type) + ';\n' + text
	}
	return text
}
