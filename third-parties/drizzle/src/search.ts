import * as interop from '@ydbjs/query/interop'
import type { GetColumnData, Simplify } from 'drizzle-orm'
import type { YdbDatabase } from './index.js'
import { type scalars, searchDefinition } from './search-schema.js'
import type { YdbTable } from './table.js'

type Keys<T extends YdbTable> = {
	[K in keyof T['_']['columns']]: T['_']['columns'][K]['_']['isPrimaryKey'] extends true
		? K
		: never
}[keyof T['_']['columns']] &
	string
type ResultFields<T extends YdbTable> = {
	[
		K in keyof T['_']['columns'] as K extends Keys<T>
			? never
			: T['_']['columns'][K]['_']['dataType'] extends keyof typeof scalars
				? K
				: never
	]: GetColumnData<T['_']['columns'][K]>
}
type Key<T extends YdbTable, K extends Keys<T> = Keys<T>> =
	K extends Keys<T>
		? Exclude<Keys<T>, K> extends never
			? T['$inferSelect'][K]
			: Pick<T['$inferSelect'], Keys<T>>
		: never
type Field<T extends YdbTable> = keyof ResultFields<T> & string
type Projection<T extends YdbTable> = readonly Field<T>[] | undefined
type SearchFields<T extends YdbTable> = Pick<T['$inferSelect'], Keys<T>> & ResultFields<T>
type SearchRequest<T extends YdbTable, S> = {
	limit: number
	prefix?: Partial<SearchFields<T>>
} & (undefined extends S ? { fields?: S } : { fields: S })
// A tuple slot holding 'title' | 'body' selects only one of those fields.
type FixedName<N, Choices = N> = N extends string ? ([Choices] extends [N] ? N : never) : never
type FixedFields<S extends readonly string[]> = {
	[K in keyof S]: K extends `${number}` ? FixedName<S[K]> : never
}[number]
type Hit<T extends YdbTable, S> = {
	key: Key<T>
	fields: S extends readonly Field<T>[]
		? Simplify<
				Pick<ResultFields<T>, FixedFields<S>> &
					Partial<Pick<ResultFields<T>, Exclude<S[number], FixedFields<S>>>>
			>
		: ResultFields<T>
}
type VectorRequest = {
	vector: readonly number[] | Float32Array | Float64Array | Uint8Array | Int8Array
	searchTopSize?: number
	mmr?: { fetchK: number; lambda?: number }
}
type Branches<V> = { text: V; vector: V }

/** Read-only search over existing indexed data. Each lookup uses a separate YDB snapshot. */
export interface YdbSearchCollection<T extends YdbTable> extends AsyncDisposable, Disposable {
	fulltext<const S extends Projection<T> = undefined>(
		request: SearchRequest<T, S> & {
			text: string
			index?: string
			filter?: Partial<SearchFields<T>>
		},
		signal?: AbortSignal
	): Promise<(Hit<T, S> & { score: number })[]>
	ann<const S extends Projection<T> = undefined>(
		request: SearchRequest<T, S> & VectorRequest & { index?: string },
		signal?: AbortSignal
	): Promise<(Hit<T, S> & { score: number })[]>
	hybrid<const S extends Projection<T> = undefined>(
		request: SearchRequest<T, S> &
			VectorRequest & {
				text: string
				indexes?: Branches<string>
				candidates?: Branches<number>
				fusion?: { kind: 'rrf'; weights?: Branches<number> }
				candidateFilter?: Partial<SearchFields<T>>
			},
		signal?: AbortSignal
	): Promise<Hit<T, S>[]>
}

type Database = Pick<YdbDatabase, '$client'>

interface SearchPeer {
	SearchCollection: new <T extends YdbTable>(
		client: Database['$client'],
		config: ReturnType<typeof searchDefinition>
	) => YdbSearchCollection<T>
}

// Resolve the optional peer through the same ESM loader as the borrowed QueryClient.
let packageName = '@ydbjs/search'
let peer: SearchPeer | undefined = Object.hasOwn(interop, 'compileFragment')
	? await import(packageName)
	: undefined

/** Reuse the database client. The caller owns the database and disposes the collection independently. */
export function searchCollection<T extends YdbTable>(
	db: Database,
	table: T
): YdbSearchCollection<T> {
	let config = searchDefinition(table)
	if (!peer)
		throw new Error(
			'Install a compatible @ydbjs/query version with compileFragment for @ydbjs/search'
		)
	// Only mapped fields belong to the search schema. Never expose destructive operations on a partial table.
	let collection = new peer.SearchCollection<T>(db.$client, config)
	return {
		fulltext: collection.fulltext.bind(collection),
		ann: collection.ann.bind(collection),
		hybrid: collection.hybrid.bind(collection),
		[Symbol.dispose]: () => collection[Symbol.dispose](),
		[Symbol.asyncDispose]: () => collection[Symbol.asyncDispose](),
	}
}
