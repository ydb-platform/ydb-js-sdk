import { SearchCollection } from '@ydbjs/search'
import type { YdbDatabase } from './index.js'
import {
	type SearchFields,
	type SearchIndexes,
	type SearchKey,
	searchDefinition,
} from './search-schema.js'
import type { YdbTable } from './table.js'

export type { SearchFields as YdbSearchFields } from './search-schema.js'

/** Read-only search over existing indexed data. Each lookup uses a separate YDB snapshot. */
export type YdbSearchCollection<T extends YdbTable> = Pick<
	SearchCollection<SearchKey<T>, SearchFields<T>, SearchIndexes<T>>,
	'fulltext' | 'ann' | 'hybrid' | typeof Symbol.dispose | typeof Symbol.asyncDispose
>

/** Reuse the database client. The caller owns the database and disposes the collection independently. */
export function searchCollection<T extends YdbTable>(
	db: Pick<YdbDatabase, '$client'>,
	table: T
): YdbSearchCollection<T> {
	// Only mapped fields belong to the search schema. Never expose destructive operations on a partial table.
	let collection = new SearchCollection(db.$client, searchDefinition(table))
	return {
		fulltext: collection.fulltext.bind(collection),
		ann: collection.ann.bind(collection),
		hybrid: collection.hybrid.bind(collection),
		[Symbol.dispose]: () => collection[Symbol.dispose](),
		[Symbol.asyncDispose]: () => collection[Symbol.asyncDispose](),
	}
}
