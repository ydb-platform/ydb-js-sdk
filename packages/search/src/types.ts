import type { OptionalType } from '@ydbjs/value/optional'
import type {
	BoolType,
	DoubleType,
	Int32Type,
	Int64Type,
	Json,
	JsonType,
	Primitive,
	Uint32Type,
	Uint64Type,
	Utf8Type,
} from '@ydbjs/value/primitive'
import type { BitVector, Float32Vector, Int8Vector, Uint8Vector } from '@ydbjs/value/vector'

export type Key = Utf8Type | Uint64Type | Int64Type | Uint32Type | Int32Type
export type KeySpec = Key | readonly string[]
export type Scalar = Key | BoolType | DoubleType | JsonType

type Codec = typeof Float32Vector | typeof Int8Vector | typeof Uint8Vector | typeof BitVector
export type VectorField = {
	vector: Codec
	dimensions: number
	/** Stable embedding model identifier, including the revision when relevant. */
	model?: string
}

export type Field = Scalar | OptionalType<Scalar> | VectorField
export type Fields = Record<string, Field>

export type Metric =
	| { distance: 'cosine' | 'euclidean' | 'manhattan'; similarity?: never }
	| { similarity: 'cosine' | 'inner_product'; distance?: never }

export type Index = {
	/** Override the physical index name while keeping a stable logical key. */
	name?: string
	field: string
	prefix?: readonly string[]
} & (
	| ({ kind: 'vector'; levels?: number; clusters?: number } & Metric)
	| {
			kind: 'fulltext'
			ranking?: 'bm25'
			tokenizer?: 'standard'
			lowercase?: boolean
			stemming?: 'english' | 'russian'
	  }
)

export type Indexes = Record<string, Index>

export type Names<F, T> = { [K in keyof F]: F[K] extends T ? K : never }[keyof F] & string
type Filterable = Exclude<Scalar, JsonType>
type FilterKey<F> = Names<F, Filterable | OptionalType<Filterable>>
type IndexKeys<F> = Names<F, Key | BoolType>

type ColumnNames<K, F> = Partial<Record<keyof Columns<K, F> & string, string>>

type Distinct<K extends readonly string[]> = K extends readonly [
	infer First,
	...infer Rest extends string[],
]
	? First extends Rest[number]
		? never
		: Distinct<Rest>
	: unknown

type KeyDeclaration<K> = K extends Key
	? { id: K; primaryKey?: never }
	: { primaryKey: K; id?: never }

export type Definition<K extends KeySpec, F extends Fields, I extends Indexes> = {
	table: string
	fields: F
	/** Physical column names for the logical key and fields. Unmapped names stay unchanged. */
	columns?: ColumnNames<NoInfer<K>, NoInfer<F>>
	indexes?: I & {
		[N in keyof I]: {
			field: I[N] extends { kind: 'vector' }
				? Names<F, VectorField>
				: Names<F, Utf8Type | OptionalType<Utf8Type>>
			prefix?: readonly Exclude<IndexKeys<F>, I[N]['field']>[]
		}
	}
} & (
	| { id: K & Key; primaryKey?: never; fields: { id?: never } }
	| { primaryKey: K & readonly [Names<F, Key>, ...Names<F, Key>[]]; id?: never }
) &
	(K extends readonly string[] ? Distinct<K> : unknown) &
	([keyof I] extends [never] ? {} : { indexes: NoInfer<I> })

type FrozenIndex<T> = {
	readonly [P in keyof T]: T[P] extends readonly string[] ? Readonly<T[P]> : T[P]
}

export type CollectionDefinition<K extends KeySpec, F extends Fields, I extends Indexes = {}> = {
	readonly table: string
	readonly columns?: Readonly<ColumnNames<K, F>>
	readonly fields: { readonly [P in keyof F]: F[P] extends VectorField ? Readonly<F[P]> : F[P] }
	readonly indexes: { readonly [P in keyof I]: FrozenIndex<I[P]> }
} & Readonly<KeyDeclaration<K>>

export type JsonData =
	| null
	| boolean
	| number
	| string
	| readonly JsonData[]
	| { readonly [name: string]: JsonData }

export type Native<T> =
	T extends OptionalType<infer U>
		? Native<U> | null | (U extends JsonType ? Json : never)
		: T extends Utf8Type
			? string
			: T extends BoolType
				? boolean
				: T extends Uint64Type | Int64Type
					? bigint
					: T extends JsonType
						? JsonData
						: T extends VectorField
							? ReturnType<InstanceType<T['vector']>['toTypedArray']>
							: number

export type Input<T> = T extends VectorField
	? | readonly number[]
		| Float32Array
		| Float64Array
		| Int8Array
		| Uint8Array
		| InstanceType<T['vector']>
	: T extends OptionalType<infer U>
		? Input<U> | null
		: T extends Scalar
			? Native<T> | Primitive<T>
			: never

export type Columns<K, F> = K extends readonly string[] ? F : F & { id: K }
export type KeyNames<K> = K extends readonly string[] ? K[number] : 'id'
export type ResultFields<K, F> = K extends readonly string[] ? Omit<F, K[number]> : F

export type Row<K, F> = { [P in keyof Columns<K, F>]: Native<Columns<K, F>[P]> }
export type RecordInput<K, F> = { [P in keyof Columns<K, F>]: Input<Columns<K, F>[P]> }

export type KeyFields<K, F> = Pick<Row<K, F>, KeyNames<K> & keyof Row<K, F>>
export type KeyInput<K, F> = K extends readonly [infer P extends keyof F]
	? Input<F[P]>
	: K extends readonly string[]
		? { [P in K[number] & keyof F]: Input<F[P]> }
		: Input<K>
export type KeyValue<K, F> = K extends readonly [infer P extends keyof F]
	? Native<F[P]>
	: K extends readonly string[]
		? KeyFields<K, F>
		: Native<K>

type Predicate<T> =
	| T
	| { in: readonly NonNullable<T>[] }
	| { ne: T }
	| (NonNullable<T> extends number | bigint | string
			? {
					gt?: NonNullable<T>
					gte?: NonNullable<T>
					lt?: NonNullable<T>
					lte?: NonNullable<T>
				}
			: never)

type Lower<T> = { gt: T; gte?: never } | { gte: T; gt?: never }
type Upper<T> = { lt: T; lte?: never } | { lte: T; lt?: never }
type Bounds<T> = (Lower<T> & Partial<Upper<T>>) | (Upper<T> & Partial<Lower<T>>)

// Equality can extend a prefix. A bound on the next column ends the range.
type RangePrefix<Parts, C> = Parts extends readonly [
	infer First extends keyof C,
	...infer Rest extends (keyof C)[],
]
	? | ({ [P in First]: Input<C[P]> | Bounds<Input<C[P]>> } & { [P in Rest[number]]?: never })
		| ({ [P in First]: Input<C[P]> } & RangePrefix<Rest, C>)
	: never

export type KeyRange<K, F> = RangePrefix<K extends readonly string[] ? K : ['id'], Columns<K, F>>

type JsonPredicate =
	| string
	| { exists: boolean; textEquals?: never }
	| { textEquals: string; exists?: never }

/** Relative JSON member paths. Plain strings only match JSON strings. */
export type JsonFilter = Readonly<Record<string, JsonPredicate>>

export type Filter<F> = {
	[P in FilterKey<F>]?: Predicate<Native<F[P]>> | Input<F[P]>
} & {
	[P in Names<F, JsonType | OptionalType<JsonType>>]?: JsonFilter
} & {
	$and?: readonly Filter<F>[]
	$or?: readonly Filter<F>[]
	$not?: Filter<F>
}

export type NonEmpty<T> = { [P in keyof T]-?: Required<Pick<T, P>> & Partial<Omit<T, P>> }[keyof T]
export type Patch<F, K = Key> = NonEmpty<{
	[P in Exclude<keyof F, KeyNames<K>>]: Input<F[P]>
}> & { [P in KeyNames<K>]?: never }
export type Group<F> = NonEmpty<{ [P in IndexKeys<F>]: Input<F[P]> }> & {
	[P in Exclude<keyof F, IndexKeys<F>>]?: never
}

type PrefixKeys<I> = I extends { prefix: readonly (infer N)[] } ? N : never
type Prefix<F, I> = [PrefixKeys<I>] extends [never]
	? { prefix?: never }
	: { prefix: { [P in PrefixKeys<I> & keyof F]: Input<F[P]> } }

export type Projection<F> = readonly (keyof F & string)[] | undefined
type Options<S> = { limit: number } & (undefined extends S ? { fields?: S } : { fields: S })

// A runtime list or a union-valued tuple slot can omit any one of its possible names.
type SingleName<N, All = N> = N extends string ? ([All] extends [N] ? N : never) : never
type FixedNames<S extends readonly string[]> = {
	[I in keyof S]: I extends `${number}` ? SingleName<S[I]> : never
}[number]

export type SelectedFields<F, S> = S extends readonly string[]
	? { [P in FixedNames<S> & keyof F]: Native<F[P]> } & {
			[P in Exclude<S[number], FixedNames<S>> & keyof F]?: Native<F[P]>
		}
	: { [P in Exclude<keyof F, Names<F, VectorField>>]: Native<F[P]> }

export type Hit<K, F, S> = {
	id: KeyValue<K, F>
	fields: SelectedFields<ResultFields<K, F>, S>
}

export type ScoredHit<K, F, S> = Hit<K, F, S> & { score: number }

export type Mmr = {
	/** Size of the candidate pool before diversification, from limit to 256. */
	fetchK: number
	/** Weight of query similarity relative to diversity. Defaults to 0.5. */
	lambda?: number
}

export type Knn<K, F, S> = {
	[P in Names<F, VectorField>]: {
		field: P
		vector: Input<F[P]>
		mmr?: Mmr
		filter?: Filter<Columns<K, F>>
	} & Metric &
		Options<S>
}[Names<F, VectorField>]

type IndexChoice<All, Name> = [Exclude<All, Name>] extends [never]
	? { index?: Name }
	: { index: Name }

type Vectors<I> = Names<I, { kind: 'vector' }>
type Texts<I> = Names<I, { kind: 'fulltext' }>

type VectorQuery<F, I extends Indexes, N extends keyof I> = {
	vector: Input<F[I[N]['field'] & keyof F]>
	searchTopSize?: number
	mmr?: Mmr
}

export type Ann<F, I extends Indexes, S> = {
	[N in Vectors<I>]: IndexChoice<Vectors<I>, N> &
		VectorQuery<F, I, N> &
		Prefix<F, I[N]> &
		Options<S>
}[Vectors<I>]

type TextFilter<F, I extends Index> = Filter<Omit<F, (PrefixKeys<I> & string) | I['field']>>

export type Fulltext<F, I extends Indexes, S> = {
	[N in Texts<I>]: IndexChoice<Texts<I>, N> & {
		text: string
		filter?: TextFilter<F, I[N]>
	} & Prefix<F, I[N]> &
		Options<S>
}[Texts<I>]

type Pairs<I> = {
	[T in Texts<I>]: {
		[V in Vectors<I>]: [PrefixKeys<I[T]> | PrefixKeys<I[V]>] extends [
			PrefixKeys<I[T]> & PrefixKeys<I[V]>,
		]
			? { text: T; vector: V }
			: never
	}[Vectors<I>]
}[Texts<I>]

export type Branches<T> = { text: T; vector: T }
export type Fusion = { kind: 'rrf'; weights?: Branches<number> }

type HybridChoice<F, I extends Indexes, Pair = Pairs<I>> = Pair extends {
	text: infer T extends keyof I
	vector: infer V extends keyof I
}
	? ([Exclude<Pairs<I>, Pair>] extends [never] ? { indexes?: Pair } : { indexes: Pair }) &
			Prefix<F, I[T]> &
			VectorQuery<F, I, V> & { candidateFilter?: TextFilter<F, I[T]> }
	: never

export type Hybrid<F, I extends Indexes, S> = HybridChoice<F, I> &
	Options<S> & {
		text: string
		candidates?: Branches<number>
		fusion?: Fusion
	}
