import type { OperationOptions, QueryClient, QueryResult, Transaction } from '@ydbjs/query'
import { inQueryScope } from '@ydbjs/query/interop'
import type { JSValue } from '@ydbjs/value'
import type { SQL } from 'drizzle-orm'
import { compile } from './dialect.js'

export type ExecuteOptions = Pick<OperationOptions, 'signal' | 'timeout'>

export function assertIndependent(client: QueryClient) {
	if (inQueryScope(client)) {
		throw new Error('Use the supplied executor inside a callback on the same QueryClient.')
	}
}

export class Session {
	#target: QueryClient | Transaction

	constructor(target: QueryClient | Transaction) {
		this.#target = target
	}

	execute(query: SQL, options?: ExecuteOptions) {
		return this.#execute<Record<string, unknown>>(query, 'object', options)
	}

	all(query: SQL, options?: ExecuteOptions) {
		return this.#execute<unknown[]>(query, 'array', options)
	}

	async run(query: SQL, options?: ExecuteOptions) {
		await this.execute(query, options)
	}

	async #execute<Row>(
		query: SQL,
		rowMode: 'object' | 'array',
		{ signal, timeout }: ExecuteOptions = {}
	) {
		let { sql, params } = compile(query)
		let parameters: Record<string, JSValue> = Object.create(null)
		for (let i = 0; i < params.length; i++) {
			parameters['$p' + i] = params[i] as JSValue
		}
		let target = this.#target
		let result: QueryResult<[Row]>
		if ('retrySession' in target) {
			assertIndependent(target)
			result = await target.retrySession({ signal, timeout }, (executor) =>
				executor.execute<[Row]>(sql, parameters, { rowMode })
			)
		} else {
			result = await target.execute<[Row]>(sql, parameters, { rowMode, signal, timeout })
		}
		let { resultSets } = result
		if (resultSets.length > 1) {
			throw new Error(
				'Expected at most one result set. Use QueryClient for multiple result sets.'
			)
		}
		if (resultSets[0]?.truncated) {
			throw new Error('YDB truncated the result set. Use pagination to read all rows.')
		}
		return resultSets[0]?.rows ?? []
	}
}
