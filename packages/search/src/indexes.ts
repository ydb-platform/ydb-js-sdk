import type { Schema } from './schema.js'
import type { ann, fulltext } from './search.js'
import type {
	Ann,
	CollectionDefinition,
	Fields,
	Fulltext,
	Indexes,
	KeySpec,
	Projection,
	ResultFields,
	ScoredHit,
} from './types.js'

type SearchRequest<K, F, I extends Indexes, S> = (Ann<F, I, S> | Fulltext<K, F, I, S>) & {
	index?: never
}

export type IndexHandles<K extends KeySpec, F extends Fields, I extends Indexes> = {
	readonly [N in keyof I]: {
		readonly definition: CollectionDefinition<K, F, I>['indexes'][N]
		create(signal?: AbortSignal): Promise<void>
		search<const S extends Projection<ResultFields<K, F>> = undefined>(
			query: SearchRequest<K, F, Pick<I, N>, S>,
			signal?: AbortSignal
		): Promise<ScoredHit<K, F, S>[]>
	}
}

type Actions<I> = {
	create(name: keyof I & string, signal?: AbortSignal): Promise<void>
	ann(name: string, query: Parameters<typeof ann>[1], signal?: AbortSignal): Promise<unknown[]>
	fulltext(
		name: string,
		query: Parameters<typeof fulltext>[1],
		signal?: AbortSignal
	): Promise<unknown[]>
}

export function bindIndexes<K extends KeySpec, F extends Fields, I extends Indexes>(
	schema: Schema,
	actions: Actions<I>
): IndexHandles<K, F, I> {
	let handles: Record<string, unknown> = Object.create(null)

	for (let [name, definition] of schema.indexes) {
		handles[name] = Object.freeze({
			definition,
			create: actions.create.bind(actions, name),
			search:
				definition.kind === 'vector'
					? actions.ann.bind(actions, name)
					: actions.fulltext.bind(actions, name),
		})
	}

	return Object.freeze(handles) as IndexHandles<K, F, I>
}
