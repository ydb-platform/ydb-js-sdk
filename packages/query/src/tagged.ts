import { type JSValue, type Value, fromJs } from '@ydbjs/value'
import type { StatementOptions } from './client.js'
import type { ResultTypes } from './result.js'

export type TaggedResultTypes = ResultTypes
export type DefaultResultTypes = ResultTypes
export type ValueRows<T extends ResultTypes> = Extract<
	{ [Index in keyof T]: unknown[] },
	ResultTypes
>
export type Parameter = JSValue

export let bindValue = fromJs
export function taggedOptions(options: StatementOptions): StatementOptions {
	return options
}
export function taggedText(text: string, _parameters: Record<string, Value>): string {
	return text
}
