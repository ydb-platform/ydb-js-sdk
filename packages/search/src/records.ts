import type { QueryClient, Transaction } from '@ydbjs/query'
import type { Value } from '@ydbjs/value'
import { List, ListType } from '@ydbjs/value/list'
import { BoolType, type Primitive, Uint64 } from '@ydbjs/value/primitive'

import { Parameters, filter } from './filter.js'
import { type Schema, keyType, object, options, positive, quote } from './schema.js'
import { checkPrimaryKey, checkVectors, describeTable } from './storage.js'
import { batch, encodeField, scalar } from './values.js'

export function patchStatement(schema: Schema, id: unknown, changes: unknown) {
	object(changes, 'patch')

	let params = new Parameters()
	let columns = [schema.column('id')]
	let assignments = Object.entries(changes).map(([name, value]) => {
		let type = schema.columns.get(name)
		if (!type || name === 'id' || value === undefined) {
			throw new TypeError(`Invalid patch field "${name}"`)
		}

		columns.push(schema.column(name))
		return params.add(encodeField(schema, name, type, value))
	})

	if (!assignments.length) {
		throw new TypeError('Expected at least one patch field')
	}

	let key = params.add(scalar(schema.id, id))
	let sql = `UPDATE ${quote(schema.table)} ON (${columns.join(', ')}) VALUES (${key}, ${assignments.join(', ')})`

	return { sql, parameters: params.values }
}

function replacement(
	schema: Schema,
	params: Parameters,
	group: unknown,
	records: unknown,
	maxRows: number
) {
	object(group, 'replacement filter')
	if (!Array.isArray(records) || !records.length || records.length > maxRows) {
		throw new RangeError(
			'Expected 1 to maxRows replacement records. Use deleteWhere to remove a group.'
		)
	}

	let rows = batch(schema, records)
	let conditions = Object.entries(group).map(([name, input]) => {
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

		return `${schema.column(name)} = ${params.add(expected)}`
	})

	if (!conditions.length) {
		throw new TypeError('Expected a non-empty replacement filter')
	}

	return { where: conditions.join(' AND '), rows }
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

	let params = new Parameters()
	let next =
		kind === 'replace'
			? replacement(schema, params, request.filter, request.records, maxRows)
			: undefined

	let table = quote(schema.table)
	let keyColumn = schema.column('id')
	let scope = next?.where ?? filter(schema, params, request.filter)
	let criteria = { ...params.values }
	let limit = params.add(new Uint64(BigInt(maxRows + 1)))
	let select: string
	let retained = new Set<unknown>()

	if (next) {
		let ids = next.rows.items.map((row) => {
			let key = row.items[schema.idPosition] as Primitive
			retained.add(key.value)
			return key
		})

		// Read both the current group and every incoming key in the same serializable attempt.
		let incoming = params.add(new List(ids, new ListType(schema.id)))
		select = `SELECT ${keyColumn} AS \`id\`, (${next.where}) AS matchesGroup FROM ${table}
			WHERE (${next.where}) OR ${keyColumn} IN ${incoming}`
	} else {
		select = `SELECT ${keyColumn} FROM ${table} WHERE ${scope}`
	}

	let sql = `${select} LIMIT ${limit}`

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
		} = await tx.execute<[[unknown, boolean?]]>(sql, params.values, {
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

		let statements: string[] = []
		let bindings: Record<string, Value> = {}

		if (next) {
			statements.push(schema.upsertSql)
			bindings['rows'] = next.rows
		}

		if (obsolete.length) {
			statements.push(`DELETE FROM ${table} WHERE ${keyColumn} IN $ids AND ${scope}`)
			Object.assign(bindings, criteria)
			bindings['ids'] = new List(obsolete, new ListType(schema.id))
		}

		if (statements.length) {
			// Keep deletion and replacement together in caller-owned transactions.
			await tx.execute(statements.join('; '), bindings, { signal })
		}

		return result.rows.length
	}
}
