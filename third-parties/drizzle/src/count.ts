import { QueryPromise, SQL, entityKind, sql } from 'drizzle-orm'
import { compile } from './dialect.js'
import { select } from './select.js'
import type { ExecuteOptions, Session } from './session.js'
import { YdbIndexView, YdbTable } from './table.js'

export function rowCount(value: unknown): number {
	if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new RangeError(
			'Expected the row count to fit a safe integer. Select the raw Uint64 for larger counts.'
		)
	}
	return Number(value)
}

export class YdbCount extends SQL<number> implements Promise<number> {
	static override readonly [entityKind] = 'YdbCount'
	readonly [Symbol.toStringTag] = 'YdbCount'
	then: Promise<number>['then'] = QueryPromise.prototype.then
	catch: Promise<number>['catch'] = QueryPromise.prototype.catch
	finally: Promise<number>['finally'] = QueryPromise.prototype.finally

	#session: Pick<Session, 'all'>
	#query: SQL

	constructor(session: Pick<Session, 'all'>, table: YdbTable | YdbIndexView, filters?: SQL) {
		if (!(table instanceof YdbTable || table instanceof YdbIndexView)) {
			throw new TypeError('Expected a YDB table or index view in $count()')
		}
		if (filters !== undefined && !(filters instanceof SQL))
			throw new TypeError('Expected a SQL condition in $count()')
		let query = select(session, { total: sql`COUNT(*)` })
			.from(table)
			.where(filters)
			.getSQL()
		super(sql`(${query})`.queryChunks)
		this.mapWith(rowCount)
		this.#session = session
		this.#query = query
	}

	toSQL() {
		return compile(this.#query)
	}

	async execute(options?: ExecuteOptions): Promise<number> {
		let rows = await this.#session.all(this.#query, options)
		return rowCount(rows[0]?.[0])
	}
}
