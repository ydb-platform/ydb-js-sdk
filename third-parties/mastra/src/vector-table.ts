import { anyUnpack } from '@bufbuild/protobuf/wkt'
import {
	type Operation,
	OperationParams_OperationMode,
	StatusIds_StatusCode as Status,
} from '@ydbjs/api/operation'
import { Entry_Type, ListDirectoryResultSchema, SchemeServiceDefinition } from '@ydbjs/api/scheme'
import { TableServiceDefinition } from '@ydbjs/api/table'
import { YDBError } from '@ydbjs/error'
import type { QueryClient } from '@ydbjs/query'
import { inspectTable } from '@ydbjs/search/interop'
import { BytesType, JsonType, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { z } from 'zod/v4'

let operationParams = { operationMode: OperationParams_OperationMode.SYNC }
let marker = 'mastra_vector_v1'

export let component = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
export let metadataNames = z
	.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/))
	.max(64)
	.refine((fields) => new Set(fields).size === fields.length)

let layout = z.strictObject({
	store: component,
	indexName: component,
	dimension: z.number().int().min(1).max(16384),
	metric: z.enum(['cosine', 'euclidean', 'dotproduct']),
	metadataFields: metadataNames,
})

export type Layout = z.infer<typeof layout>

function checked(operation?: Operation) {
	if (!operation?.ready) {
		throw new Error('YDB did not confirm completion of the schema operation')
	}

	if (operation.status !== Status.SUCCESS) {
		throw new YDBError(operation.status, operation.issues)
	}

	return operation.result
}

export class VectorTables {
	#client: QueryClient
	#store: string
	#prefix: string
	#database: string

	constructor(client: QueryClient, store: string) {
		this.#client = client
		this.#store = store
		this.#prefix = 'mastra_' + store.length + '_' + store + '_'
		this.#database = client.driver.database.replace(/\/$/, '')
	}

	table(indexName: string) {
		return this.#prefix + component.parse(indexName)
	}

	async create(config: Omit<Layout, 'store'>, signal?: AbortSignal) {
		let spec = layout.parse({ ...config, store: this.#store })
		let path = this.#database + '/' + this.table(spec.indexName)
		let attribute = JSON.stringify(spec)

		if (Buffer.byteLength(attribute) > 4096) {
			throw new RangeError('YDB vector layout exceeds the 4096-byte table attribute limit')
		}

		let columns = [
			{ name: 'id', type: new Utf8Type().encode() },
			{ name: 'embedding', type: new BytesType().encode() },
			{ name: 'metadata', type: new JsonType().encode() },
			...spec.metadataFields.map((name) => ({
				name: `meta_${name}`,
				type: new Utf8Type().encode(),
			})),
		]

		await this.#client.retrySession({ signal }, async (session, attempt) => {
			let rpc = this.#client.driver.createClient(TableServiceDefinition, session.nodeId)
			let { operation } = await rpc.createTable(
				{
					sessionId: session.sessionId,
					operationParams,
					path,
					columns,
					primaryKey: ['id'],
					attributes: { [marker]: attribute },
				},
				{ signal: attempt }
			)

			if (operation?.ready && operation.status === Status.ALREADY_EXISTS) {
				return
			}

			checked(operation)
		})
	}

	async open(indexName: string, signal?: AbortSignal) {
		let { table, spec, open } = await this.#read(indexName, signal)
		let extra: Record<`meta_${string}`, Utf8Type> = Object.create(null)

		for (let field of spec.metadataFields) {
			extra[`meta_${field}`] = new Utf8Type()
		}

		let fields = Object.assign(extra, {
			id: new Utf8Type(),
			metadata: new JsonType(),
			embedding: { vector: Float32Vector, dimensions: spec.dimension },
		})

		let rows = open({ table, primaryKey: ['id'], fields })
		return {
			spec,
			rows,
			[Symbol.dispose]() {
				rows[Symbol.dispose]()
			},
		}
	}

	async #read(indexName: string, signal?: AbortSignal) {
		let result = await this.#inspect(indexName, signal)
		if (!result) {
			throw new Error('Expected a YDBVector-managed table')
		}

		return result
	}

	async #inspect(indexName: string, signal?: AbortSignal) {
		let table = this.table(indexName)
		let { attributes, open } = await inspectTable(this.#client, table, signal)
		let value = attributes[marker]
		if (!value) {
			return undefined
		}

		let spec = layout.parse(JSON.parse(value))
		if (spec.store !== this.#store || spec.indexName !== indexName) {
			throw new Error('YDBVector table ownership mismatch')
		}

		return { spec, table, open }
	}

	async list(signal?: AbortSignal) {
		// Directory listing does not acquire a session, so it must wait for discovery itself.
		let operationSignal = signal
			? AbortSignal.any([signal, this.#client.signal])
			: this.#client.signal

		await this.#client.driver.ready(operationSignal)

		let rpc = this.#client.driver.createClient(SchemeServiceDefinition)
		let { operation } = await rpc.listDirectory(
			{ path: this.#database, operationParams },
			{ signal: operationSignal }
		)

		let result = checked(operation)
		let directory = result && anyUnpack(result, ListDirectoryResultSchema)
		if (!directory) {
			throw new Error('Expected a YDB directory listing')
		}

		let names: string[] = []

		for (let item of directory.children) {
			if (item.type === Entry_Type.TABLE && item.name.startsWith(this.#prefix)) {
				let name = item.name.slice(this.#prefix.length)
				if (!component.safeParse(name).success) {
					continue
				}

				// Verify ownership before advertising a same-prefix table. Bound work to one session.
				// oxlint-disable-next-line no-await-in-loop
				if (await this.#inspect(name, signal)) {
					names.push(name)
				}
			}
		}

		return names.sort()
	}

	async drop(indexName: string, signal?: AbortSignal) {
		await this.#read(indexName, signal)

		let path = this.#database + '/' + this.table(indexName)

		await this.#client.retrySession({ signal }, async (session, attempt) => {
			let rpc = this.#client.driver.createClient(TableServiceDefinition, session.nodeId)
			let { operation } = await rpc.dropTable(
				{ sessionId: session.sessionId, operationParams, path },
				{ signal: attempt }
			)

			checked(operation)
		})
	}
}
