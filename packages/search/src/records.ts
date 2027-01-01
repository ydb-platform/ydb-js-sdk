import { type Fragment, type QueryClient, type Transaction, fragment, join } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import { List, ListType } from '@ydbjs/value/list'
import { BoolType, type Primitive, Uint64 } from '@ydbjs/value/primitive'

import { filter } from './filter.js'
import { type Schema, entries, keyType, options, positive } from './schema.js'
import { checkPrimaryKey, checkVectors, describeTable } from './storage.js'
import { batch, encodeField, scalar } from './values.js'

export function patchStatement(schema: Schema, id: unknown, changes: unknown) {
	let columns = ['id']
	let assignments = entries(changes, 'patch').map(([name, value]) => {
		let type = schema.columns.get(name)
		if (!type || name === 'id' || value === undefined) {
			throw new TypeError(`Invalid patch field "${name}"`)
		}

		columns.push(name)
		return fragment`${encodeField(schema, name, type, value)}`
	})

	if (!assignments.length) {
		throw new TypeError('Expected at least one patch field')
	}

	let key = scalar(schema.id, id)

	return fragment`UPDATE ${schema.tableId} ON (${schema.columnList(columns)}) VALUES (${key}, ${join(assignments, ', ')})`
}

function replacement(schema: Schema, group: unknown, records: unknown, maxRows: number) {
	if (!Array.isArray(records) || !records.length || records.length > maxRows) {
		throw new RangeError(
			'Expected 1 to maxRows replacement records. Use deleteWhere to remove a group.'
		)
	}

	let rows = batch(schema, records)
	let conditions = entries(group, 'replacement filter').map(([name, input]) => {
		let type = schema.columns.get(name)
		if (name === 'id' || (!keyType(type) && !(type instanceof BoolType))) {
			throw new TypeError(
				`Expected a required string, integer or boolean group field, got "${name}"`
			)
		}

		let expected = scalar(type, input)
		let position = schema.row.names.indexOf(name)

		for (let row of rows.items) {
			if ((row.items[position] as Primitive).value !== expected.value) {
				throw new TypeError(`Replacement record does not match "${name}"`)
			}
		}

		return fragment`${schema.column(name)} = ${expected}`
	})

	if (!conditions.length) {
		throw new TypeError('Expected a non-empty replacement filter')
	}

	return { where: join(conditions, ' AND '), rows }
}

// Prepare immutable parameters before the first attempt. Only the matched keys vary on retry.
export function groupWrite(
	client: QueryClient,
	schema: Schema,
	request: { filter: unknown; maxRows: number; records?: unknown },
	kind: 'replace' | 'delete'
) {
	options(
		request,
		kind === 'replace' ? ['filter', 'maxRows', 'records'] : ['filter', 'maxRows'],
		kind + 'Where'
	)
	let maxRows = positive(request.maxRows, 'maxRows', 4096)

	let next =
		kind === 'replace'
			? replacement(schema, request.filter, request.records, maxRows)
			: undefined

	let table = schema.tableId
	let keyColumn = schema.column('id')
	let scope = next?.where ?? filter(schema, request.filter)
	let limit = new Uint64(BigInt(maxRows + 1))
	let select: Fragment
	let retained = new Set<unknown>()

	if (next) {
		let ids = next.rows.items.map((row) => {
			let key = row.items[schema.idPosition] as Primitive
			retained.add(key.value)
			return key
		})

		// Read both the current group and every incoming key in the same serializable attempt.
		let incoming = new List(ids, new ListType(schema.id))
		select = fragment`SELECT ${keyColumn} AS \`id\`, (${next.where}) AS matchesGroup FROM ${table}
			WHERE (${next.where}) OR ${keyColumn} IN ${incoming}`
	} else {
		select = fragment`SELECT ${keyColumn} FROM ${table} WHERE ${scope}`
	}

	let lookup = compileFragment(fragment`${select} LIMIT ${limit}`)

	return async (tx: Transaction, signal: AbortSignal) => {
		if (
			tx.isolation !== 'serializableReadWrite' &&
			tx.isolation !== 'strictSerializableReadWrite'
		) {
			throw new TypeError('Group writes require a serializable read-write transaction')
		}

		// Deleting by a partial primary key could affect rows outside the selected group.
		let actual = await describeTable(client, schema, signal, tx)
		checkPrimaryKey(schema, actual)
		if (next) {
			checkVectors(schema, actual)
		}

		let {
			resultSets: [result],
		} = await tx.execute<[[unknown, boolean?]]>(lookup.text, lookup.params, {
			rowMode: 'array',
			signal,
		})

		if (!result || result.truncated) {
			throw new Error('Incomplete group lookup')
		}
		if (result.rows.length > maxRows) {
			throw new RangeError(`More than maxRows (${maxRows}) records matched`)
		}

		let obsolete: Primitive[] = []

		for (let [id, matches] of result.rows) {
			if (next && matches !== true) {
				throw new Error('Replacement ID belongs to another group')
			}

			if (!retained.has(id)) {
				obsolete.push(scalar(schema.id, id))
			}
		}

		if (retained.size + obsolete.length > maxRows) {
			throw new RangeError(`Replacement touches more than maxRows (${maxRows}) distinct IDs`)
		}

		let statements: Fragment[] = []
		if (next) {
			statements.push(schema.upsert(next.rows))
		}

		if (obsolete.length) {
			let ids = new List(obsolete, new ListType(schema.id))
			statements.push(
				fragment`DELETE FROM ${table} WHERE ${keyColumn} IN ${ids} AND ${scope}`
			)
		}

		if (statements.length) {
			// Keep deletion and replacement together in caller-owned transactions.
			let { text, params } = compileFragment(join(statements, '; '))
			await tx.execute(text, params, { signal })
		}

		return result.rows.length
	}
}
