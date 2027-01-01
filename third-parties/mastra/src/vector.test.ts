import { create } from '@bufbuild/protobuf'
import { type Any, anyPack } from '@bufbuild/protobuf/wkt'
import { Mastra } from '@mastra/core/mastra'
import { MastraVector } from '@mastra/core/vector'

import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import {
	Entry_Type,
	ListDirectoryResponseSchema,
	ListDirectoryResultSchema,
	SchemeServiceDefinition,
} from '@ydbjs/api/scheme'
import {
	CreateTableResponseSchema,
	DescribeTableResponseSchema,
	DescribeTableResultSchema,
	DropTableResponseSchema,
	TableServiceDefinition,
} from '@ydbjs/api/table'
import { QueryClient, SessionPoolClosedError, query } from '@ydbjs/query'
import { Double, Json, type Primitive, Uint64, Utf8 } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'
import { expect, test, vi } from 'vitest'

import {
	resultPart,
	startClientServer,
	statusPart,
} from '../../../packages/query/src/client.fixtures.ts'
import { YDBVector } from './index.ts'

let ready = { ready: true, status: Status.SUCCESS }
let layout = { indexName: 'docs', dimension: 2, metadataFields: ['language'] }

// Keep DDL metadata in the fixture, including across adapter instances. A live test checks YDB persistence.
async function fixture(beforeDescribe?: () => Promise<void>, affected = 3n) {
	let table = create(DescribeTableResultSchema)
	let created = 0
	let describeResponse = vi.fn((result: Any) =>
		create(DescribeTableResponseSchema, { operation: { ...ready, result } })
	)
	let dropResponse = vi.fn(() => create(DropTableResponseSchema, { operation: ready }))

	let server = await startClientServer({
		async *executeQuery(req) {
			let q = req.query.value
			if (!q || !('text' in q) || !q.text.includes('SELECT') || q.text.includes('UPSERT')) {
				yield statusPart(Status.SUCCESS)
				return
			}

			if (
				q.text.includes('LIMIT') &&
				!q.text.includes('Knn::') &&
				!q.text.includes('ListLength')
			) {
				yield resultPart([])
				return
			}

			let cells: Primitive[] =
				q.text.includes('COUNT(*)') || q.text.includes('ListLength')
					? [new Uint64(q.text.includes('ListLength') ? affected : 3n)]
					: [new Utf8('a'), new Double(3), new Json('{"language":"ru"}')]
			if (q.text.includes('AS `_search_score`, `metadata`, `embedding`')) {
				cells.push(new Float32Vector([1, 0]))
			}

			yield create(ExecuteQueryResponsePartSchema, {
				status: Status.SUCCESS,
				resultSet: {
					columns: cells.map((cell, i) => ({ name: 'c' + i, type: cell.type.encode() })),
					rows: [{ items: cells.map((cell) => cell.encode()) }],
				},
			})
		},
	})

	server.server.add(TableServiceDefinition, {
		createTable(req) {
			created++
			if (table.columns.length) {
				return create(CreateTableResponseSchema, {
					operation: { ready: true, status: Status.ALREADY_EXISTS },
				})
			}

			table = create(DescribeTableResultSchema, {
				columns: req.columns,
				primaryKey: req.primaryKey,
				attributes: req.attributes,
			})

			return create(CreateTableResponseSchema, { operation: ready })
		},

		async describeTable() {
			let result = anyPack(DescribeTableResultSchema, table)
			await beforeDescribe?.()
			return describeResponse(result)
		},

		dropTable() {
			table = create(DescribeTableResultSchema)
			return dropResponse()
		},
	})

	server.server.add(SchemeServiceDefinition, {
		listDirectory() {
			let directory = create(ListDirectoryResultSchema, {
				children: [
					{ name: 'mastra_3_ydb_docs', type: Entry_Type.TABLE },
					{ name: 'other', type: Entry_Type.TABLE },
				],
			})

			return create(ListDirectoryResponseSchema, {
				operation: { ...ready, result: anyPack(ListDirectoryResultSchema, directory) },
			})
		},
	})

	return {
		server,
		dropResponse,
		describeResponse,

		pauseNextDescription() {
			let entered = Promise.withResolvers<void>()
			let resume = Promise.withResolvers<void>()
			beforeDescribe = () => {
				beforeDescribe = undefined
				entered.resolve()
				return resume.promise
			}

			return {
				entered: entered.promise,
				resume: resume.resolve,
				[Symbol.dispose]: resume.resolve,
			}
		},

		get created() {
			return created
		},

		get descriptions() {
			return describeResponse.mock.calls.length
		},

		get table() {
			return table
		},

		[Symbol.dispose]() {
			server[Symbol.dispose]()
		},
	}
}

test('the adapter borrows exactly one client and respects its SQL callback scope', async ({
	signal,
}) => {
	using f = await fixture()
	await using queryClient = new QueryClient(f.server.driver, { poolOptions: { maxSize: 1 } })
	let sql = query(queryClient)

	expect(() => {
		// @ts-expect-error The constructor accepts one source even when both refer to the same pool.
		return new YDBVector({ id: 'ydb', queryClient, sql })
	}).toThrow(/exactly one/)

	expect(() => {
		// @ts-expect-error The store requires a connection source.
		return new YDBVector({ id: 'ydb' })
	}).toThrow(/exactly one/)

	expect(() => {
		// @ts-expect-error A driver is not a QueryClient.
		return new YDBVector({ id: 'ydb', queryClient: f.server.driver })
	}).toThrow(/shared/)

	expect(() => {
		// @ts-expect-error An existing driver cannot be combined with a connection string.
		return new YDBVector({
			id: 'ydb',
			driver: f.server.driver,
			connectionString: f.server.driver.cs.href,
		})
	}).toThrow(/exactly one/)

	expect(() => {
		// @ts-expect-error Driver options only apply to a new driver.
		return new YDBVector({ id: 'ydb', driver: f.server.driver, driverOptions: {} })
	}).toThrow(/driverOptions/)

	expect(() => {
		return new YDBVector({ id: 'ydb', connectionString: ' ' })
	}).toThrow(/connectionString/)

	expect(() => {
		return new YDBVector({ id: 'bad/path', connectionString: 'bad url' })
	}).toThrow(/pattern|format/i)

	expect(f.server.createCount).toBe(0)

	let store = new YDBVector({ id: 'ydb', queryClient })
	await store.createIndex({ ...layout, signal })

	await sql.do({ signal }, async () => {
		await expect(store.describeIndex({ indexName: 'docs', signal })).rejects.toThrow(
			/outside SQL/
		)
	})
	await store.close()

	let reader = new YDBVector({ id: 'ydb', sql })
	expect(await reader.describeIndex({ indexName: 'docs', signal })).toMatchObject({ count: 3 })
	await reader.close()

	expect(f.server.createCount).toBe(1)
	expect(queryClient.closed).toBe(false)

	await sql.do({ signal }, async () => {})
	expect(f.server.deleted).toEqual([])
})

test('the adapter drains a multi-step operation before releasing its pool and keeps the supplied driver open', async ({
	signal,
}) => {
	let entered = Promise.withResolvers<void>()
	let resume = Promise.withResolvers<void>()

	using f = await fixture(() => {
		entered.resolve()
		return resume.promise
	})

	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let creating = store.createIndex({ ...layout, signal })
	await Promise.race([entered.promise, creating])

	let closing = store.close()
	try {
		expect(store.close()).toBe(closing)
		await expect(store.listIndexes(signal)).rejects.toThrow(/closed/)
		expect(f.server.deleted).toEqual([])
	} finally {
		resume.resolve()
	}

	await creating
	await closing
	expect(f.server.deleted).toHaveLength(1)

	await f.server.driver.ready(signal)
	await using next = new YDBVector({ id: 'ydb', driver: f.server.driver })
	expect(await next.describeIndex({ indexName: 'docs', signal })).toMatchObject({ count: 3 })
})

test('a connection string opens an independent pool and releases it on async disposal', async ({
	signal,
}) => {
	using f = await fixture()
	let settings = {
		id: 'ydb',
		connectionString: f.server.driver.cs.href,
		driverOptions: { 'ydb.sdk.enable_discovery': false },
	}

	{
		await using store = new YDBVector(settings)
		await store.createIndex({ ...layout, signal })
		expect(f.server.deleted).toHaveLength(0)
	}
	expect(f.server.deleted).toHaveLength(1)

	await using reader = new YDBVector(settings)
	expect(await reader.describeIndex({ indexName: 'docs', signal })).toMatchObject({ count: 3 })
	expect(f.server.createCount).toBe(2)
})

test('Mastra registers the vector store and persists the schema independently of the object', async ({
	signal,
}) => {
	using f = await fixture()
	await using sql = query(f.server.driver, { poolOptions: { maxSize: 1 } })
	let store = new YDBVector({ id: 'ydb', sql })
	expect(store).toBeInstanceOf(MastraVector)

	let mastra = new Mastra({ vectors: { ydb: store }, logger: false })
	expect(mastra.getVector('ydb')).toBe(store)

	await store.createIndex({ ...layout, metric: 'euclidean', signal })
	expect(f.table.columns.map((c) => c.name)).toEqual([
		'id',
		'embedding',
		'metadata',
		'meta_language',
	])

	let other = new YDBVector({ id: 'ydb', sql, disableInit: true })
	await other.createIndex({ ...layout, metric: 'euclidean', signal })
	await expect(other.createIndex({ ...layout, signal })).rejects.toThrow(/different/)
	expect(f.created).toBe(1)

	expect(await other.listIndexes(signal)).toEqual(['docs'])
	expect(await other.describeIndex({ indexName: 'docs', signal })).toEqual({
		dimension: 2,
		metric: 'euclidean',
		count: 3,
	})

	let req = {
		indexName: 'docs',
		queryVector: [1, 2],
		filter: { language: { $eq: 'ru' } },
		signal,
	}

	expect(await other.query({ ...req, includeVector: true })).toEqual([
		{ id: 'a', score: 0.25, vector: [1, 0], metadata: { language: 'ru' } },
	])
	expect(await other.query({ ...req, minScore: 0.25 })).toEqual([])

	await expect(other.deleteIndex({ indexName: 'docs', signal })).rejects.toThrow(/disabled/)
	await store.deleteIndex({ indexName: 'docs', signal })
	expect(f.dropResponse).toHaveBeenCalledTimes(1)
})

test('createIndex and a cold reader each describe once and reuse the layout across queries', async ({
	signal,
}) => {
	using f = await fixture()
	await using sql = query(f.server.driver, { poolOptions: { maxSize: 1 } })
	await using store = new YDBVector({ id: 'ydb', sql })
	let request = { indexName: 'docs', queryVector: [1, 0], signal }

	await store.createIndex({ ...layout, signal })
	expect(f.descriptions).toBe(1)

	let hits = await store.query(request)
	expect(hits).toMatchObject([{ id: 'a' }])
	expect(f.descriptions).toBe(1)

	await using reader = new YDBVector({ id: 'ydb', sql })
	expect(await reader.query(request)).toEqual(hits)
	expect(f.descriptions).toBe(2)

	expect(await reader.query({ ...request, filter: { language: 'ru' } })).toEqual(hits)
	expect(await store.query(request)).toEqual(hits)
	expect(f.descriptions).toBe(2)
	expect(f.server.executions).toHaveLength(4)
})

test('a warm query needs only ExecuteQuery even if schema access is lost', async ({ signal }) => {
	using f = await fixture()
	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await store.createIndex({ ...layout, signal })

	f.describeResponse.mockReturnValue(
		create(DescribeTableResponseSchema, {
			operation: { ready: true, status: Status.UNAUTHORIZED },
		})
	)
	let hits = await store.query({ indexName: 'docs', queryVector: [1, 0], signal })

	expect(hits).toMatchObject([{ id: 'a' }])
	expect(f.server.executions).toHaveLength(1)
	await expect(store.deleteIndex({ indexName: 'docs', signal })).rejects.toMatchObject({
		code: Status.UNAUTHORIZED,
	})
	expect(f.dropResponse).not.toHaveBeenCalled()
})

test('concurrent cold queries share one description and cancel independently', async ({
	signal,
}) => {
	using f = await fixture()

	await using owner = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await owner.createIndex({ ...layout, signal })

	await using reader = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let request = { indexName: 'docs', queryVector: [1, 0], signal }
	let controller = new AbortController()

	using paused = f.pauseNextDescription()
	let before = f.descriptions
	let first = reader.query({ ...request, signal: controller.signal })
	await Promise.race([paused.entered, first])

	let second = reader.query(request)
	controller.abort()
	await expect(first).rejects.toMatchObject({ name: 'AbortError' })

	paused.resume()
	expect(await second).toMatchObject([{ id: 'a' }])
	expect(f.descriptions - before).toBe(1)
	expect(f.server.executions).toHaveLength(1)
})

test('cancelling the last cold query lets a later lookup start afresh', async ({ signal }) => {
	using f = await fixture()

	await using owner = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await owner.createIndex({ ...layout, signal })
	await using reader = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let controller = new AbortController()

	using paused = f.pauseNextDescription()
	let request = { indexName: 'docs', queryVector: [1, 0], signal }
	let first = reader.query({ ...request, signal: controller.signal })
	await Promise.race([paused.entered, first])
	controller.abort()
	await expect(first).rejects.toMatchObject({ name: 'AbortError' })

	expect(await reader.query(request)).toMatchObject([{ id: 'a' }])
	expect(f.server.executions).toHaveLength(1)
})

test('a failed cold lookup leaves no reader behind and a retry checks the schema again', async ({
	signal,
}) => {
	using f = await fixture()
	await using owner = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await owner.createIndex({ ...layout, signal })

	await using reader = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let request = { indexName: 'docs', queryVector: [1, 0], signal }
	let before = f.descriptions

	f.table.primaryKey = ['meta_language', 'id']
	await expect(reader.query(request)).rejects.toThrow(/primary key/i)
	expect(f.server.executions).toHaveLength(0)

	f.table.primaryKey = ['id']
	expect(await reader.query(request)).toMatchObject([{ id: 'a' }])
	expect(f.descriptions - before).toBe(2)
})

test('repeated initialization leaves an in-flight lookup usable', async ({ signal }) => {
	using f = await fixture()
	await using owner = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await owner.createIndex({ ...layout, signal })

	await using reader = new YDBVector({ id: 'ydb', driver: f.server.driver, disableInit: true })
	let request = { indexName: 'docs', queryVector: [1, 0], signal }
	let [hits] = await Promise.all([
		reader.query(request),
		reader.createIndex({ ...layout, signal }),
	])

	expect(hits).toMatchObject([{ id: 'a' }])
	let before = f.descriptions
	expect(await reader.query(request)).toEqual(hits)
	expect(f.descriptions).toBe(before)
})

test('a late description cannot repopulate the cache after a drop', async ({ signal }) => {
	using f = await fixture()

	await using owner = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await using reader = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let indexName = 'docs'
	await owner.createIndex({ ...layout, signal })

	using paused = f.pauseNextDescription()
	let pending = reader.query({ indexName, queryVector: [1, 0], signal })
	await Promise.race([paused.entered, pending])

	await Promise.all([
		expect(pending).rejects.toThrow(/index.*changed/i),
		reader.deleteIndex({ indexName, signal }),
	])
	await owner.createIndex({ indexName, dimension: 3, metric: 'euclidean', signal })
	paused.resume()

	expect(f.server.executions).toHaveLength(0)
	let hits = await reader.query({ indexName, queryVector: [1, 0, 0], signal })
	expect(hits).toMatchObject([{ score: 0.25 }])
})

test('deleteIndex checks ownership again and forgets the layout when the name is reused', async ({
	signal,
}) => {
	using f = await fixture()
	await using sql = query(f.server.driver)
	await using store = new YDBVector({ id: 'ydb', sql })
	let indexName = 'docs'

	await store.createIndex({ ...layout, signal })
	let beforeDrop = f.descriptions

	await store.deleteIndex({ indexName, signal })
	expect(f.descriptions).toBe(beforeDrop + 1)

	await using other = new YDBVector({ id: 'ydb', sql })
	await other.createIndex({ indexName, dimension: 3, metric: 'euclidean', signal })
	let beforeQuery = f.descriptions
	let request = { indexName, queryVector: [1, 0, 0], signal }

	expect(await store.query(request)).toMatchObject([{ score: 0.25 }])
	expect(await store.query(request)).toMatchObject([{ score: 0.25 }])
	expect(f.descriptions).toBe(beforeQuery + 1)
})

test('an unconfirmed drop invalidates the layout before the next query', async ({ signal }) => {
	using f = await fixture()
	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await store.createIndex({ ...layout, signal })

	f.dropResponse.mockReturnValueOnce(create(DropTableResponseSchema))
	await expect(store.deleteIndex({ indexName: 'docs', signal })).rejects.toThrow(/confirm/)
	let beforeQuery = f.descriptions

	await expect(store.query({ indexName: 'docs', queryVector: [1, 0], signal })).rejects.toThrow(
		/managed/
	)
	expect(f.descriptions).toBe(beforeQuery + 1)
	expect(f.server.executions).toHaveLength(0)
})

test('incomplete or foreign ownership prevents destructive operations', async ({ signal }) => {
	using f = await fixture()
	await using sql = query(f.server.driver)
	let store = new YDBVector({ id: 'ydb', sql })

	await expect(store.deleteIndex({ indexName: 'docs', signal })).rejects.toThrow(/managed/)
	await store.createIndex({ ...layout, signal })

	let foreign = new YDBVector({ id: 'other', sql })
	await expect(foreign.deleteIndex({ indexName: 'docs', signal })).rejects.toThrow(/ownership/)
	expect(f.dropResponse).not.toHaveBeenCalled()
})

test('a managed table with a changed primary key rejects ID-only mutations', async ({ signal }) => {
	using f = await fixture()
	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	await store.createIndex({ ...layout, signal })

	f.table.primaryKey = ['meta_language', 'id']
	let target = { indexName: 'docs', id: 'a', signal }

	await expect(
		store.updateVector({ ...target, update: { metadata: { language: 'en' } } })
	).rejects.toThrow(/primary key/i)
	await expect(store.deleteVector(target)).rejects.toThrow(/primary key/i)

	expect(f.server.executions).toHaveLength(0)
})

test('input, dimensions, filter budgets and IDs are checked before DML', async ({ signal }) => {
	using f = await fixture()
	await using sql = query(f.server.driver)
	let store = new YDBVector({ id: 'ydb', sql })

	await expect(store.createIndex({ ...layout, indexName: '../escape' })).rejects.toThrow(Error)
	await expect(store.query({ indexName: 'docs', filter: { language: 'ru' } })).rejects.toThrow(
		/dense/
	)

	await expect(
		store.deleteVectors({ indexName: 'docs', filter: { language: 'ru' } })
	).rejects.toThrow(/maxGroupRows/)

	await expect(
		store.query({ indexName: 'docs', queryVector: [1, 2], signal: AbortSignal.abort() })
	).rejects.toMatchObject({ name: 'AbortError' })
	expect(f.server.createCount).toBe(0)

	await store.createIndex({ ...layout, signal })
	let input = { indexName: 'docs', vectors: [[1, 0]], metadata: [{ language: 'ru' }], signal }

	await expect(store.upsert({ ...input, vectors: [[0, 0]] })).rejects.toThrow(/normalize/i)
	await expect(store.upsert({ ...input, vectors: [[1]] })).rejects.toThrow(/dimension/)
	await expect(store.upsert({ ...input, metadata: [{}] })).rejects.toThrow(/language/)
	await expect(store.upsert({ ...input, ids: [''] })).rejects.toThrow(/ID/)

	await expect(
		store.query({
			indexName: 'docs',
			queryVector: [1, 0],
			filter: { secret: { $regex: 'x' } },
			signal,
		})
	).rejects.toThrow(/Unsupported field operator/)

	await expect(
		store.updateVector({
			indexName: 'docs',
			filter: { language: 'ru' },
			update: { vector: [2, 1] },
			signal,
		})
	).rejects.toThrow(/filter/)

	expect(f.server.executions).toHaveLength(0)

	let [id] = await store.upsert(input)
	expect(id).toMatch(/^[a-f0-9-]{36}$/)

	await store.updateVector({
		indexName: 'docs',
		id: id!,
		update: { metadata: { language: 'en' } },
		signal,
	})

	await store.deleteVector({ indexName: 'docs', id: id!, signal })
	await store.deleteVectors({ indexName: 'docs', ids: ['a', 'b'], signal })
	expect(f.server.executions).toHaveLength(4)

	await expect(
		sql.begin({ signal }, async () => {
			await store.upsert(input)
		})
	).rejects.toMatchObject({
		cause: expect.objectContaining({ message: expect.stringMatching(/outside SQL/) }),
	})
})

test('source replacement and deletion isolate mutable inputs across the schema lookup', async ({
	signal,
}) => {
	using f = await fixture()
	await using sql = query(f.server.driver)
	let store = new YDBVector({ id: 'ydb', sql, maxGroupRows: 10 })
	await store.createIndex({ ...layout, signal })

	let filter = { language: 'ru' }
	let incoming = {
		indexName: 'docs',
		ids: ['r1'],
		vectors: [[1, 0]],
		metadata: [{ language: 'ru' }],
		deleteFilter: filter,
		signal,
	}

	let pending = store.upsert(incoming)
	incoming.vectors[0]![0] = 0
	incoming.metadata[0]!.language = 'fr'
	filter.language = 'other'

	expect(await pending).toEqual(['r1'])
	let lookup = f.server.executions[0]!
	expect(Object.values(lookup.parameters).some((p) => p.value?.value.value === 'ru')).toBe(true)
	expect(f.server.commits).toHaveLength(1)

	let deleting = store.deleteVectors({ indexName: 'docs', filter, signal })
	filter.language = 'fr'
	await deleting

	expect(
		Object.values(f.server.executions[2]!.parameters).some(
			(p) => p.value?.value.value === 'other'
		)
	).toBe(true)
	expect(f.server.commits).toHaveLength(2)
})

test('vector index hints stay optional and reopening preserves explicit metadata fields', async ({
	signal,
}) => {
	using f = await fixture()
	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let index = { indexName: 'docs', dimension: 2, signal }

	await store.createIndex({ ...index, metadataFields: ['project'] })
	await store.createIndex({ ...index, metadataIndexes: ['thread_id', 'resource_id'] })
	await store.createIndex(index)

	await expect(store.createIndex({ ...index, metadataFields: [] })).rejects.toThrow(/different/)
	await expect(store.createIndex({ ...index, metadataIndexes: ['invalid.key'] })).rejects.toThrow(
		/format|pattern/i
	)

	expect(f.table.columns.map((c) => c.name)).toEqual([
		'id',
		'embedding',
		'metadata',
		'meta_project',
	])
})

test('oversized layout attributes and closed borrowed clients fail before RPC', async ({
	signal,
}) => {
	using f = await fixture()
	await using queryClient = new QueryClient(f.server.driver)
	await using store = new YDBVector({ id: 'ydb', queryClient })

	let metadataFields = Array.from({ length: 64 }, (_, i) => 'm' + String(i).padStart(62, '0'))

	await expect(store.createIndex({ ...layout, metadataFields, signal })).rejects.toThrow(
		/4096-byte/
	)
	expect(f.server.createCount).toBe(0)

	await queryClient.close()

	await expect(store.listIndexes(signal)).rejects.toBeInstanceOf(SessionPoolClosedError)
	await expect(store.describeIndex({ indexName: 'docs', signal })).rejects.toBeInstanceOf(
		SessionPoolClosedError
	)
})

test('Memory cleanup checks both index identity and the stored dimension', async ({ signal }) => {
	using f = await fixture()
	await using store = new YDBVector({ id: 'ydb', driver: f.server.driver })
	let filter = { thread_id: 'current' }

	await expect(
		store.deleteVectors({ indexName: 'memory_messages_backup', filter, signal })
	).rejects.toThrow(/maxGroupRows/)
	expect(f.server.createCount).toBe(0)

	let indexName = 'memory_messages_3'
	await store.createIndex({ indexName, dimension: 2, signal })
	await expect(store.deleteVectors({ indexName, filter, signal })).rejects.toThrow(/dimension/)
	expect(f.server.executions).toHaveLength(0)
})

test('cancelling Memory cleanup after a committed page stops the next page', async ({ signal }) => {
	class Store extends YDBVector {
		warn = vi.spyOn(this.logger, 'warn').mockImplementation(() => {})
	}

	let controller = new AbortController()
	using f = await fixture(async () => {
		if (f.server.commits.length) controller.abort(new Error('stop cleanup'))
	}, 256n)
	await using store = new Store({ id: 'ydb', driver: f.server.driver })
	let indexName = 'memory_observations_2'
	await store.createIndex({ indexName, dimension: 2, signal })

	await expect(
		store.deleteVectors({
			indexName,
			filter: { thread_id: 'private' },
			signal: AbortSignal.any([controller.signal, signal]),
		})
	).rejects.toThrow(/stop cleanup/)

	expect(f.server.executions).toHaveLength(1)
	expect(f.server.commits).toHaveLength(1)
	expect(store.warn).toHaveBeenCalledWith('YDB Memory vector cleanup did not complete', {
		completed: 256,
	})
})
