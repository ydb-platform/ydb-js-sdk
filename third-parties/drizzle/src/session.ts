import type { OperationOptions, QueryClient } from '@ydbjs/query'
import { inQueryScope } from '@ydbjs/query/interop'
import type { JSValue } from '@ydbjs/value'
import type { SQL } from 'drizzle-orm'
import { compile } from './dialect.js'

export type ExecuteOptions = Pick<OperationOptions, 'signal' | 'timeout'>

export class Session {
	#client: QueryClient

	constructor(client: QueryClient) {
		this.#client = client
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
		if (inQueryScope(this.#client)) {
			throw new Error(
				'Cannot start a separate query inside a callback on the same QueryClient.'
			)
		}
		let { sql, params } = compile(query)
		let parameters: Record<string, JSValue> = Object.create(null)
		for (let i = 0; i < params.length; i++) {
			parameters['$p' + i] = params[i] as JSValue
		}
		let { resultSets } = await this.#client.retrySession({ signal, timeout }, (executor) =>
			executor.execute<[Row]>(sql, parameters, { rowMode })
		)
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
