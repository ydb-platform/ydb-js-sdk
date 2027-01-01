import { randomUUID } from 'node:crypto'

import { anyUnpack } from '@bufbuild/protobuf/wkt'
import { OperationParams_OperationMode, StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import {
	type DescribeTableResult,
	DescribeTableResultSchema,
	type TableIndexDescription,
	TableServiceDefinition,
	VectorIndexSettings_VectorType as VectorType,
} from '@ydbjs/api/table'
import { Type_PrimitiveTypeId as PrimitiveId, type Type as WireType } from '@ydbjs/api/value'
import { YDBError } from '@ydbjs/error'
import type { QueryClient, QueryExecutor, Transaction } from '@ydbjs/query'
import { JsonType } from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'

import { type Schema, base, object, vectorType } from './schema.js'
import { validateIndex } from './validate-index.js'

let marker = 'ydbjs_vectors_v1'
let operationParams = { operationMode: OperationParams_OperationMode.SYNC }

function tablePath(client: QueryClient, table: string) {
	return table.startsWith('/') ? table : client.driver.database.replace(/\/$/, '') + '/' + table
}

export function describeTable(
	client: QueryClient,
	schema: Pick<Schema, 'table'>,
	signal: AbortSignal,
	tx?: Transaction
) {
	async function describe(
		session: QueryExecutor,
		attempt: AbortSignal
	): Promise<DescribeTableResult> {
		let rpc = client.driver.createClient(TableServiceDefinition, session.nodeId)
		let { operation } = await rpc.describeTable(
			{
				path: tablePath(client, schema.table),
				sessionId: session.sessionId,
				operationParams,
			},
			{ signal: attempt }
		)

		if (!operation?.ready) {
			throw new Error('DescribeTable did not return a completed operation.')
		}
		if (operation.status !== Status.SUCCESS) {
			throw new YDBError(operation.status, operation.issues)
		}

		let result = operation.result && anyUnpack(operation.result, DescribeTableResultSchema)
		if (!result) {
			throw new Error('DescribeTable did not return a table description.')
		}

		return result
	}

	// An existing transaction may hold the only available lease. Never start a nested retry.
	return tx
		? describe(tx, AbortSignal.any([signal, tx.signal]))
		: client.retrySession({ signal, idempotent: true }, describe)
}

function primitive(type: WireType | undefined) {
	let value = type?.type
	if (value?.case === 'optionalType') {
		value = value.value.item?.type
	}

	return value?.case === 'typeId' ? value.value : undefined
}

// External tables may allow SQL NULL. Check the underlying type here and the actual
// value on read; explicit schema validation still requires matching nullability.
export function checkColumn(schema: Schema, name: string, type: WireType | undefined) {
	let expected = schema.columns.get(name)!
	let actual = primitive(type)
	if (actual !== base(expected).id) {
		let found = actual === undefined ? 'unknown' : PrimitiveId[actual]
		throw new Error(
			`Table "${schema.table}" requires column "${schema.columnName(name)}" of type ${typeToString(expected)}, found ${found}.`
		)
	}
}

export function checkPrimaryKey(schema: Schema, table: DescribeTableResult) {
	let primaryKey = schema.primaryKey.map((field) => schema.columnName(field))

	if (
		table.primaryKey.length !== primaryKey.length ||
		primaryKey.some((name, i) => table.primaryKey[i] !== name)
	) {
		throw new Error(
			`Table "${schema.table}" requires primary key (${primaryKey.join(', ')}), found (${table.primaryKey.join(', ')}).`
		)
	}

	checkColumns(schema, table, schema.primaryKey)
}

export function checkColumns(schema: Schema, table: DescribeTableResult, names: Iterable<string>) {
	for (let name of names) {
		let physical = schema.columnName(name)
		let column = table.columns.find((item) => item.name === physical)

		checkColumn(schema, name, column?.type)
	}
}

function vectorAttribute(schema: Schema) {
	let fields = Object.fromEntries(
		Array.from(schema.vectors, ([name, field]) => [
			schema.columnName(name),
			{ type: vectorType(field), dimensions: field.dimensions, model: field.model },
		])
	)

	// CreateTable can return SUCCESS for an existing table. A creation ID distinguishes
	// that case without interpreting warnings or overwriting another writer's metadata.
	let value = JSON.stringify({ creation: randomUUID(), fields })
	if (Buffer.byteLength(value) > 4096) {
		throw new RangeError('Vector settings exceed the 4096-byte YDB attribute limit')
	}

	return value
}

export function checkVectors(
	schema: Schema,
	table: DescribeTableResult,
	names: Iterable<string> = schema.vectors.keys()
) {
	if (!schema.vectors.size) {
		return true
	}

	let value = table.attributes[marker]
	let fields: Record<string, unknown> | undefined

	if (value !== undefined) {
		let layout: unknown = JSON.parse(value)
		object(layout, 'stored vector layout')
		object(layout.fields, 'stored vector fields')
		fields = layout.fields
	}

	let verified = true

	for (let name of names) {
		let field = schema.vectors.get(name)!
		let column = schema.columnName(name)
		checkColumn(schema, name, table.columns.find((item) => item.name === column)?.type)

		// A vector index records the format and dimensions, but never the encoder identity.
		if (!fields && field.model !== undefined) {
			throw new Error(
				`Cannot verify the embedding model for "${column}" in table "${schema.table}". Missing ${marker} table attribute.`
			)
		}

		let expected = vectorType(field)
		let mismatch = () =>
			new Error(
				`Column "${column}" must use ${field.dimensions}-dimensional ${expected} vectors in table "${schema.table}".`
			)

		let known = false
		if (fields) {
			let stored = Object.hasOwn(fields, column) ? fields[column] : undefined
			object(stored, 'stored vector field ' + column)

			if (stored.type !== expected || stored.dimensions !== field.dimensions) {
				throw mismatch()
			}
			if (stored.model !== field.model) {
				throw new Error(
					`Embedding model mismatch for "${column}" in table "${schema.table}".`
				)
			}
			known = true
		}

		for (let index of table.indexes) {
			if (
				index.indexColumns.at(-1) !== column ||
				index.type.case !== 'globalVectorKmeansTreeIndex'
			) {
				continue
			}

			let settings = index.type.value.vectorSettings?.settings
			if (
				settings?.vectorDimension !== field.dimensions ||
				settings.vectorType === undefined ||
				VectorType[settings.vectorType] !== expected.toUpperCase()
			) {
				throw mismatch()
			}

			known = true
		}

		verified &&= known
	}

	return verified
}

type VectorLayout =
	| boolean
	| {
			table: DescribeTableResult
			checked: Map<string, boolean>
	  }

function inspect(
	schema: Schema,
	table: DescribeTableResult,
	vectors: VectorLayout,
	trackIndexes: boolean
) {
	let columns = new Map(table.columns.map(({ name, type }) => [name, type]))
	let nullableJson = schema.nullableJson
	let mismatches: Map<string, WireType | undefined> | undefined

	// An unrelated column may differ on an external table. Reject only operations
	// that use it, even when the first request selected a different set of fields.
	for (let name of schema.defaults) {
		let type = schema.columns.get(name)!
		let actual = columns.get(schema.columnName(name))

		if (primitive(actual) !== base(type).id) {
			mismatches ??= new Map()
			mismatches.set(name, actual)
		}

		if (type instanceof JsonType && actual?.type.case === 'optionalType') {
			if (nullableJson === schema.nullableJson) nullableJson = new Set(nullableJson)
			nullableJson.add(name)
		}
	}

	let indexes: Map<string, TableIndexDescription | true> | undefined
	if (trackIndexes) {
		indexes = new Map()
		for (let [name, definition] of schema.indexes) {
			let physical = definition.name ?? name
			let index = table.indexes.find((item) => item.name === physical)
			if (index) indexes.set(name, index)
		}
	}

	return { nullableJson, mismatches, vectors, indexes, validated: false }
}

// Release the table description once all vectors have been checked. A caller
// replacing the table must reopen the collection or call validate().
export class TableLayout {
	#schema: Schema
	#client: QueryClient
	#state: ReturnType<typeof inspect> | undefined
	#generation = 0

	// Only callers that need index checks before an external operation retain index metadata.
	trackIndexes = false

	constructor(client: QueryClient, schema: Schema) {
		this.#client = client
		this.#schema = schema
	}

	get schema() {
		return this.#schema
	}

	get validated() {
		return this.#state?.validated ?? false
	}

	invalidate() {
		this.#state = undefined
		return ++this.#generation
	}

	remember(verified: boolean, table: DescribeTableResult, generation: number, validated = false) {
		if (generation !== this.#generation) return

		this.#state = inspect(this.#schema, table, verified, this.trackIndexes)
		this.#state.validated = validated
	}

	raw(names: readonly string[]) {
		let fields = this.#state?.nullableJson ?? this.#schema.nullableJson
		return fields.size > 0 && names.some((name) => fields.has(name))
	}

	async #describe(signal: AbortSignal, tx?: Transaction) {
		let generation = this.#generation
		let table = await describeTable(this.#client, this.#schema, signal, tx)
		checkPrimaryKey(this.#schema, table)

		let vectors = this.#schema.vectors.size
			? { table, checked: new Map<string, boolean>() }
			: true
		let state = inspect(this.#schema, table, vectors, this.trackIndexes)

		// A concurrent validation or index build may have invalidated this snapshot.
		if (generation === this.#generation && this.#state === undefined) {
			this.#state = state
		}

		return state
	}

	async checkSearch(signal: AbortSignal, names: readonly string[]) {
		let state = this.#state ?? (await this.#describe(signal))

		try {
			for (let name of names) {
				let index = state.indexes?.get(name)
				if (index === true) continue

				validateIndex(this.#schema, name, index)
				state.indexes?.set(name, true)
			}

			this.#checkVectors(state)
		} catch (error) {
			// A later request may see a completed build or a newly created index.
			if (state === this.#state) this.invalidate()
			throw error
		}
	}

	checkWrite(signal: AbortSignal, tx?: Transaction) {
		return this.check(signal, tx, undefined, this.#schema.defaults)
	}

	async checkKey(signal: AbortSignal, tx?: Transaction, fields?: Iterable<string>) {
		let state = this.#state ?? (await this.#describe(signal, tx))
		this.#checkColumns(state, fields)
	}

	#checkColumns({ mismatches }: ReturnType<typeof inspect>, fields?: Iterable<string>) {
		if (!mismatches || !fields) return

		for (let name of fields) {
			if (mismatches.has(name)) checkColumn(this.#schema, name, mismatches.get(name))
		}
	}

	checkFields(
		signal: AbortSignal,
		names: readonly string[],
		{
			vectorField,
			tx,
			inputs,
		}: {
			vectorField?: string | undefined
			tx?: Transaction | undefined
			inputs?: Iterable<string>
		} = {}
	) {
		let vectors = this.#schema.vectors
		if (!vectors.size || typeof this.#state?.vectors === 'boolean') {
			return this.checkKey(signal, tx, inputs)
		}

		let selected = names.filter((name) => vectors.has(name))
		if (vectorField && !selected.includes(vectorField)) selected.push(vectorField)

		return selected.length
			? this.check(signal, tx, selected, inputs)
			: this.checkKey(signal, tx, inputs)
	}

	async check(
		signal: AbortSignal,
		tx?: Transaction,
		names?: readonly string[],
		fields?: Iterable<string>
	) {
		let state = this.#state ?? (await this.#describe(signal, tx))
		this.#checkColumns(state, fields)
		return this.#checkVectors(state, names)
	}

	#checkVectors(state: ReturnType<typeof inspect>, names?: readonly string[]) {
		let { vectors } = state
		if (typeof vectors === 'boolean') return vectors

		if (!names) {
			state.vectors = checkVectors(this.#schema, vectors.table)
			return state.vectors
		}

		let verified = true
		for (let name of names) {
			let known = vectors.checked.get(name)
			if (known === undefined) {
				known = checkVectors(this.#schema, vectors.table, [name])
				vectors.checked.set(name, known)
			}
			verified &&= known
		}

		if (vectors.checked.size === this.#schema.vectors.size) {
			state.vectors = !Array.from(vectors.checked.values()).includes(false)
		}

		return verified
	}
}

export async function createVectorTable(
	client: QueryClient,
	schema: Schema,
	ifNotExists: boolean,
	signal: AbortSignal
) {
	let value = vectorAttribute(schema)
	let path = tablePath(client, schema.table)
	let columns = Array.from(schema.columns, ([field, type]) => ({
		name: schema.columnName(field),
		type: type.encode(),
	}))

	await client.retrySession({ signal }, async (session, attempt) => {
		let rpc = client.driver.createClient(TableServiceDefinition, session.nodeId)
		let { operation } = await rpc.createTable(
			{
				path,
				columns,
				sessionId: session.sessionId,
				primaryKey: schema.primaryKey.map((field) => schema.columnName(field)),
				attributes: { [marker]: value },
				operationParams,
			},
			{ signal: attempt }
		)

		if (!operation?.ready) {
			throw new Error('CreateTable did not return a completed operation.')
		}
		if (
			operation.status !== Status.SUCCESS &&
			!(ifNotExists && operation.status === Status.ALREADY_EXISTS)
		) {
			throw new YDBError(operation.status, operation.issues)
		}
	})

	let actual = await describeTable(client, schema, signal)
	if (!ifNotExists && actual.attributes[marker] !== value) {
		throw new Error(
			`Table "${schema.table}" already exists or its creation could not be confirmed.`
		)
	}

	return actual
}
