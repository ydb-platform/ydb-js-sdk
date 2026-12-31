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
import { checkColumns, checkPrimaryKey, checkVectors, describeTable } from './storage.js'
import { validateDescription } from './validate.js'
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

function deleteGroup(
	schema: Schema,
	input: unknown,
	maxRows: number,
	page: boolean,
	fields: Set<string>
) {
	let condition = filter(schema, input, { fields })
	let columns = schema.columnList(schema.primaryKey)
	let limit = new Uint64(BigInt(page ? maxRows : maxRows + 1))
	let budget = new Uint64(BigInt(maxRows))

	// Only atomic deletion probes one extra key. An oversized group must produce no writes even
	// when the caller catches the error and commits the enclosing transaction.
	let { text, params } = compileFragment(fragment`
		$matches = SELECT ${columns} FROM ${schema.tableId} WHERE ${condition} LIMIT ${limit};
		$keys = COALESCE((SELECT AGGREGATE_LIST(TableRow()) FROM $matches), []);
		$count = ListLength($keys);

		DELETE FROM ${schema.tableId} ON
			SELECT * FROM AS_TABLE($keys) WHERE $count <= ${budget};

		SELECT $count AS affected`)

	return async (tx: Transaction, signal: AbortSignal) => {
		let {
			resultSets: [result],
		} = await tx.execute<[[bigint]]>(text, params, {
			rowMode: 'array',
			signal,
		})

		let count = result?.rows[0]?.[0]
		if (
			!result ||
			result.truncated ||
			result.rows.length !== 1 ||
			typeof count !== 'bigint' ||
			count < 0n
		) {
			throw new Error('Invalid group deletion count')
		}

		if (count > maxRows) {
			throw new RangeError(`More than maxRows (${maxRows}) records matched`)
		}

		return Number(count)
	}
}

function replaceGroup(schema: Schema, input: unknown, records: unknown, maxRows: number) {
	let { rows, where } = replacement(schema, input, records, maxRows)
	let retained = new Set<unknown>()
	let ids = rows.items.map((row) => {
		let key = rowKey(schema, row)
		retained.add(keyToken(key))
		return key
	})

	// Read both the current group and every incoming key in the same serializable attempt.
	let incoming = keyCondition(schema, ids)
	let columns = schema.columnList(schema.primaryKey)
	let limit = new Uint64(BigInt(maxRows + 1))
	let lookup = compileFragment(fragment`
		SELECT ${columns}, (${where}) AS \`__ydb_matches_group\`
		FROM ${schema.tableId}
		WHERE (${where}) OR ${incoming}
		LIMIT ${limit}`)

	return async (tx: Transaction, signal: AbortSignal) => {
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
			if (row[schema.primaryKey.length] !== true) {
				throw new Error('Replacement ID belongs to another group')
			}

			if (!retained.has(resultToken(schema, row))) {
				obsolete.push(resultValues(schema, row))
			}
		}

		if (retained.size + obsolete.length > maxRows) {
			throw new RangeError(`Replacement touches more than maxRows (${maxRows}) distinct IDs`)
		}

		let statements: Fragment[] = [schema.upsert(rows)]
		if (obsolete.length) {
			let stale = keyCondition(schema, obsolete)
			statements.push(fragment`DELETE FROM ${schema.tableId} WHERE ${stale} AND ${where}`)
		}

		// Keep deletion and replacement together in caller-owned transactions.
		let { text, params } = compileFragment(join(statements, '; '))
		await tx.execute(text, params, { signal })

		return result.rows.length
	}
}

// Prepare immutable parameters before the first attempt. Only the matched keys vary on retry.
export function groupWrite(
	client: QueryClient,
	schema: Schema,
	...[request, kind]:
		| [request: { filter: unknown; maxRows: number; records: unknown }, kind: 'replace']
		| [request: { filter: unknown; maxRows: number }, kind: 'delete' | 'deleteDocument']
		| [request: { filter: unknown; limit: number }, kind: 'page']
) {
	let fields = new Set<string>()
	let write: (tx: Transaction, signal: AbortSignal) => Promise<number>

	if (kind === 'replace') {
		options(request, ['filter', 'maxRows', 'records'], 'replaceWhere')
		let maxRows = positive(request.maxRows, 'maxRows', 4096)
		write = replaceGroup(schema, request.filter, request.records, maxRows)
	} else if (kind === 'page') {
		options(request, ['filter', 'limit'], 'deletePage')
		let limit = positive(request.limit, 'limit', 4096)
		write = deleteGroup(schema, request.filter, limit, true, fields)
	} else {
		options(request, ['filter', 'maxRows'], 'deleteWhere')
		let maxRows = positive(request.maxRows, 'maxRows', 4096)
		write = deleteGroup(schema, request.filter, maxRows, false, fields)
	}

	return async (tx: Transaction, signal: AbortSignal) => {
		if (
			tx.isolation !== 'serializableReadWrite' &&
			tx.isolation !== 'strictSerializableReadWrite'
		) {
			throw new TypeError('Group writes require a serializable read-write transaction')
		}

		let actual = await describeTable(client, schema, signal, tx)
		if (kind === 'deleteDocument') {
			validateDescription(schema, actual, [])
			return write(tx, signal)
		}

		checkPrimaryKey(schema, actual)
		checkColumns(schema, actual, kind === 'replace' ? schema.defaults : fields)

		if (kind === 'replace') {
			checkVectors(schema, actual)
		}

		return write(tx, signal)
	}
}
