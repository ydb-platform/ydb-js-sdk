import { type Fragment, type QueryClient, type Transaction, fragment, join } from '@ydbjs/query'
import { compileFragment } from '@ydbjs/query/interop'
import { Tuple } from '@ydbjs/value/tuple'
import { BoolType, type Primitive, Uint64 } from '@ydbjs/value/primitive'

import { filter } from './filter.js'
import {
	type EncodedKey,
	encodeKey,
	keyCondition,
	keyToken,
	resultToken,
	resultValues,
	rowKey,
} from './keys.js'
import { type Schema, entries, keyType, options, positive } from './schema.js'
import { checkPrimaryKey, checkVectors, describeTable } from './storage.js'
import { batch, encodeField, scalar } from './values.js'

export function patchStatement(schema: Schema, id: unknown, changes: unknown) {
	let patch = entries(changes, 'patch')
	if (!patch.length) {
		throw new TypeError('Expected at least one patch field')
	}

	let key = encodeKey(schema, id)
	let names = [...schema.primaryKey]
	let values = (key instanceof Tuple ? key.items : [key]).map((part) => fragment`${part}`)

	for (let [name, value] of patch) {
		let type = schema.columns.get(name)
		if (!type || schema.primaryKey.includes(name) || value === undefined) {
			throw new TypeError(`Invalid patch field "${name}"`)
		}

		names.push(name)
		values.push(fragment`${encodeField(schema, name, type, value)}`)
	}

	return fragment`UPDATE ${schema.tableId} ON (${schema.columnList(names)}) VALUES (${join(values, ', ')})`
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
		if (
			(schema.primaryKey.length === 1 && schema.primaryKey.includes(name)) ||
			(!keyType(type) && !(type instanceof BoolType))
		) {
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
	let columns = schema.columnList(schema.primaryKey)
	let scope = next?.where ?? filter(schema, request.filter)
	let limit = new Uint64(BigInt(maxRows + 1))
	let select: Fragment
	let retained = new Set<unknown>()

	if (next) {
		let ids = next.rows.items.map((row) => {
			let key = rowKey(schema, row)
			retained.add(keyToken(key))
			return key
		})

		// Read both the current group and every incoming key in the same serializable attempt.
		let incoming = keyCondition(schema, ids)
		select = fragment`SELECT ${columns}, (${next.where}) AS \`__ydb_matches_group\` FROM ${table}
			WHERE (${next.where}) OR ${incoming}`
	} else {
		select = fragment`SELECT ${columns} FROM ${table} WHERE ${scope}`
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
		} = await tx.execute<[unknown[]]>(lookup.text, lookup.params, {
			rowMode: 'array',
			signal,
		})

		if (!result || result.truncated) {
			throw new Error('Incomplete group lookup')
		}
		if (result.rows.length > maxRows) {
			throw new RangeError(`More than maxRows (${maxRows}) records matched`)
		}

		let obsolete: EncodedKey[] = []

		for (let row of result.rows) {
			if (next && row[schema.primaryKey.length] !== true) {
				throw new Error('Replacement ID belongs to another group')
			}

			if (!retained.has(resultToken(schema, row))) {
				obsolete.push(resultValues(schema, row))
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
			let ids = keyCondition(schema, obsolete)
			statements.push(fragment`DELETE FROM ${table} WHERE ${ids} AND ${scope}`)
		}

		if (statements.length) {
			// Keep deletion and replacement together in caller-owned transactions.
			let { text, params } = compileFragment(join(statements, '; '))
			await tx.execute(text, params, { signal })
		}

		return result.rows.length
	}
}
