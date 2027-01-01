import { QueryPromise, entityKind, mapRelationalRow } from 'drizzle-orm'
import type {
	BuildQueryResult,
	BuildRelationalQueryResult,
	DBQueryConfigColumns,
	DBQueryConfigExtras,
	DBQueryConfigRelationsOrderBy,
	EmptyFilter,
	GetTableViewFieldSelection,
	RelationsFilter,
	TableRelationalConfig,
	TablesRelationalConfig,
} from 'drizzle-orm/relations'
import { compile } from './dialect.js'
import { relationalSQL } from './relations-query.js'
import type { ExecuteOptions, Session } from './session.js'

type QueryOptions<
	R extends TablesRelationalConfig,
	T extends TableRelationalConfig,
	Kind extends 'one' | 'many',
	Fields extends GetTableViewFieldSelection<T['table']> = GetTableViewFieldSelection<T['table']>,
> = {
	columns?: DBQueryConfigColumns<Fields>
	extras?: DBQueryConfigExtras<T['table']>
	where?: RelationsFilter<T, R> | EmptyFilter
	orderBy?: DBQueryConfigRelationsOrderBy<T, R>
	offset?: number
	limit?: Kind extends 'many' ? number : never
	with?: keyof T['relations'] extends never
		? never
		: {
				[K in keyof T['relations']]?:
					| boolean
					| QueryOptions<
							R,
							R[T['relations'][K]['targetTableName']],
							T['relations'][K]['relationType']
					  >
			}
}

export type YdbRelationalQueries<R extends TablesRelationalConfig> = {
	[K in keyof R]: YdbRelationalQueryBuilder<R, R[K]>
}

export class YdbRelationalQuery<Result> extends QueryPromise<Result> {
	static override readonly [entityKind] = 'YdbRelationalQuery'

	#session: Session
	#query: BuildRelationalQueryResult
	#first: boolean

	constructor(session: Session, query: BuildRelationalQueryResult, first: boolean) {
		super()
		this.#session = session
		this.#query = query
		this.#first = first
	}

	toSQL() {
		return compile(this.#query.sql)
	}

	override async execute(options?: ExecuteOptions): Promise<Result> {
		let rows = await this.#session.execute(this.#query.sql, options)
		if (this.#query.selection.length) mapRelationalRow(rows, false, this.#query.selection)
		return (this.#first ? rows[0] : rows) as Result
	}
}

export class YdbRelationalQueryBuilder<
	R extends TablesRelationalConfig,
	T extends TableRelationalConfig,
> {
	#session: Session
	#relations: R
	#table: T

	constructor(session: Session, relations: R, table: T) {
		this.#session = session
		this.#relations = relations
		this.#table = table
	}

	findMany<C extends QueryOptions<R, T, 'many'>>(
		config?: QueryOptions<R, T, 'many'> extends C ? C : QueryOptions<R, T, 'many'>
	): YdbRelationalQuery<BuildQueryResult<R, T, C>[]> {
		let query = relationalSQL(this.#relations, this.#table, config, false)
		return new YdbRelationalQuery(this.#session, query, false)
	}

	findFirst<C extends QueryOptions<R, T, 'one'>>(
		config?: QueryOptions<R, T, 'one'> extends C ? C : QueryOptions<R, T, 'one'>
	): YdbRelationalQuery<BuildQueryResult<R, T, C> | undefined> {
		let query = relationalSQL(this.#relations, this.#table, config, true)
		return new YdbRelationalQuery(this.#session, query, true)
	}
}

export function relationalQueries<R extends TablesRelationalConfig>(
	session: Session,
	relations: R
): YdbRelationalQueries<R> {
	let queries: YdbRelationalQueries<R> = Object.create(null)
	for (let key in relations) {
		if (Object.hasOwn(relations, key)) {
			queries[key] = new YdbRelationalQueryBuilder(session, relations, relations[key]!)
		}
	}
	return queries
}
