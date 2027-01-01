import type { QueryClient } from '@ydbjs/query'

import { Operations, SearchCollection, kTableLayout } from './collection.js'
import { quote } from './schema.js'
import { describeTable } from './storage.js'
import type { Definition, Fields, Indexes, KeySpec } from './types.js'
import { validateLayout } from './validate.js'

export {
	fieldBytes,
	float32VectorBytes,
	maxBatchBytes,
	maxBatchRows,
	maxVectorDimensions,
} from './budget.js'

/** Read adapter attributes and open a collection against the same table description. */
export async function inspectTable(client: QueryClient, table: string, signal?: AbortSignal) {
	quote(table)

	using operations = new Operations(client)
	let actual = await operations.run(signal, (operation) =>
		describeTable(operations.client, { table }, operation)
	)

	function open<const K extends KeySpec, const F extends Fields, const I extends Indexes = {}>(
		definition: Definition<K, F, I>
	) {
		let rows = new SearchCollection(client, definition)
		let layout = rows[kTableLayout]

		try {
			if (layout.schema.table !== table) {
				throw new TypeError('Expected a collection for the inspected table')
			}

			validateLayout(layout, actual, layout.invalidate())
			return rows
		} catch (error) {
			rows[Symbol.dispose]()
			throw error
		}
	}

	return { attributes: Object.freeze(actual.attributes), open }
}
