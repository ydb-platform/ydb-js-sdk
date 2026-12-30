import { create } from '@bufbuild/protobuf'
import { expect, test } from 'vitest'
import { abortable } from '@ydbjs/abortable'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { YDBError } from '@ydbjs/error'
import { Fragment, QueryClient, fragment, query, unsafe } from '@ydbjs/query'
import { fromYdb, toJs } from '@ydbjs/value'
import { Optional, OptionalType } from '@ydbjs/value/optional'
import {
	Int32Type,
	Json,
	JsonType,
	Uint32Type,
	Uint64,
	Uint64Type,
	Utf8Type,
} from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import {
	onAbort,
	resultPart,
	startClientServer,
	statusPart,
} from '../../query/src/client.fixtures.ts'
import { SearchCollection, SearchImportError } from './index.ts'
import { mockTables } from './table.fixtures.ts'

let definition = {
	table: 'docs',
	primaryKey: ['id'],
	fields: {
		id: new Uint64Type(),
		body: new Utf8Type(),
		language: new Utf8Type(),
		year: new Uint32Type(),
		metadata: new JsonType(),
		author: new OptionalType(new Utf8Type()),
		embedding: { vector: Float32Vector, dimensions: 2 },
	},

	indexes: {
		ann: { kind: 'vector', field: 'embedding', prefix: ['language'], distance: 'cosine' },
		text: { kind: 'fulltext', field: 'body', ranking: 'bm25', prefix: ['language'] },
	},
} as const

let doc = {
	id: 2n ** 63n,
	body: 'Article',
	language: 'en',
	year: 2026,
	metadata: { tag: 'search' },
	author: null,
	embedding: [1, 0],
}

test('rejects malformed rows, mixed keys and query options before requesting a session', async () => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	let { author, ...partial } = doc
	expect(author).toBeNull()

	// @ts-expect-error Plain JavaScript can omit nullable fields.
	await expect(db.upsert([partial])).rejects.toThrow(/author/)
	await expect(db.upsert([doc, { ...doc, id: new Uint64(doc.id) }])).rejects.toThrow(/Duplicate/)
	await expect(db.upsert([{ ...doc, year: -1 }])).rejects.toThrow(/year/)

	await expect(db.upsert([{ ...doc, embedding: [1e-50, 0] }])).rejects.toThrow(/nonzero/)
	await expect(db.upsert([{ ...doc, embedding: new Float32Vector([NaN, 0]) }])).rejects.toThrow(
		/finite/
	)

	await expect(
		db.knn({ field: 'embedding', vector: [0], distance: 'euclidean', limit: 1 })
	).rejects.toThrow(/2 coordinates/)

	let request = {
		index: 'ann',
		vector: [1, 0],
		prefix: { language: 'en' },
		filter: { year: 2026 },
		limit: 1,
	} as const

	await expect(db.ann(request)).rejects.toThrow(/filter/)
	// @ts-expect-error A prefix is required by this index.
	await expect(db.ann({ index: 'ann', vector: [1, 0], limit: 1 })).rejects.toThrow(/prefix/)

	await expect(
		db.fulltext({
			index: 'text',
			text: 'article',
			prefix: { language: 'en' },
			filter: { $or: [] },
			limit: 1,
		})
	).rejects.toThrow(/non-empty/)

	expect(server.createCount).toBe(0)
})

test('nullable JSON survives a get followed by an upsert', async ({ signal }) => {
	let metadata = new OptionalType(new JsonType())
	let rows = [new Optional(new Json('null')), new Optional(null, metadata.itemType)]

	using server = await startClientServer({
		async *executeQuery(request) {
			if (
				request.query.value &&
				'text' in request.query.value &&
				request.query.value.text.startsWith('UPSERT')
			) {
				yield statusPart(Status.SUCCESS)
				return
			}

			yield create(ExecuteQueryResponsePartSchema, {
				status: Status.SUCCESS,
				resultSet: {
					columns: [
						{ name: 'id', type: new Uint64Type().encode() },
						{ name: 'metadata', type: metadata.encode() },
					],
					rows: rows.map((value, i) => {
						return { items: [new Uint64(BigInt(i)).encode(), value.encode()] }
					}),
				},
			})
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, {
		table: 'docs',
		primaryKey: ['id'],
		fields: { id: new Uint64Type(), metadata },
	})

	let records = await docs.get([0n, 1n], signal)
	await docs.upsert(records, signal)

	expect(
		server.executions[1]!.parameters.$p0!.value!.items.map((item) => {
			return item.items[1]!.value.case
		})
	).toEqual(['textValue', 'nullFlagValue'])

	expect(records[0]!.metadata).toBeInstanceOf(Json)
	expect(records[1]!.metadata).toBeNull()
})

test('cosine rejects unsafe Float32 norm products before requesting a session', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	await Promise.all(
		[1e-30, 1e-12, 1e10, 1e30].map(async (x) => {
			let vector = [x, 0]

			await expect(
				db.knn({ field: 'embedding', vector, similarity: 'cosine', limit: 1 }, signal)
			).rejects.toThrow(/norm/)
			await expect(db.upsert([{ ...doc, embedding: vector }], signal)).rejects.toThrow(/norm/)
		})
	)

	expect(server.createCount).toBe(0)
})

test('replays the same typed batch after abort without observing later mutations', async ({
	signal,
}) => {
	let attempt = 0

	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(++attempt === 1 ? Status.ABORTED : Status.SUCCESS)
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	let embedding = new Float32Vector([1, 0])
	let row = { ...doc, embedding }

	let work = db.upsert([row], signal)
	embedding.value.fill(0)
	row.body = 'changed'
	await work

	expect(server.executions).toHaveLength(2)
	let [first, second] = server.executions
	expect(first!.parameters).toEqual(second!.parameters)
	expect(first!.query.value).toMatchObject({ text: expect.stringMatching(/^UPSERT INTO /) })

	let batch = first!.parameters.$p0!
	expect(batch.type?.type.case).toBe('listType')

	let values = batch.value!.items[0]!.items

	expect(
		values.map((item) => {
			return item.value.value
		})
	).toContain(doc.id)
	expect(
		values.map((item) => {
			return item.value.value
		})
	).toContain('Article')

	let bytes = values.find((item) => {
		return item.value.case === 'bytesValue'
	})!.value.value as Uint8Array

	expect([...bytes]).toEqual([...new Float32Vector([1, 0]).value])
	expect(first!.txControl?.commitTx).toBe(true)
})

test('import pulls sequentially, closes a stopped source and reports only acknowledged rows', async ({
	signal,
}) => {
	let pulled = 0
	let closed = false
	let reads: number[] = []

	using server = await startClientServer({
		async *executeQuery() {
			reads.push(pulled)
			yield statusPart(reads.length === 1 ? Status.SUCCESS : Status.UNDETERMINED)
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	async function* source() {
		try {
			for (let id = 1n; id <= 8n; id++) {
				pulled++
				yield { ...doc, id }
			}
		} finally {
			closed = true
		}
	}

	let error = await db.import(source(), { batchSize: 2 }, signal).catch((cause: unknown) => cause)

	expect(error).toBeInstanceOf(SearchImportError)
	expect(error).toMatchObject({ completed: 2, cause: { code: Status.UNDETERMINED } })
	expect(reads).toEqual([2, 4])
	expect(closed).toBe(true)
})

test('a failed attempt cannot leak hits into a later result or return truncated rows', async ({
	signal,
}) => {
	let calls = 0

	using server = await startClientServer({
		async *executeQuery() {
			let part = resultPart([++calls])
			part.resultSet!.truncated = calls === 3
			yield part

			if (calls === 1) {
				yield statusPart(Status.OVERLOADED)
			}
		},
	})

	mockTables(server, undefined, ['id'], new Int32Type())
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, {
		...definition,
		fields: { ...definition.fields, id: new Int32Type() },
	})

	let request = {
		text: 'private input',
		vector: [1, 0],
		prefix: { language: 'en' },
		fields: [],
		limit: 1,
	} as const

	expect(await db.hybrid(request, signal)).toEqual([{ key: 2, fields: {} }])
	await expect(db.hybrid(request, signal)).rejects.toThrow(/truncated/)

	expect(server.executions[0]!.query.value).toMatchObject({
		text: expect.stringContaining('HybridRank('),
	})
	expect(server.executions[0]!.query.value).not.toMatchObject({
		text: expect.stringContaining('private input'),
	})
})

test('synchronous disposal cancels an active operation and leaves the pool usable', async ({
	signal,
}) => {
	let started = Promise.withResolvers<void>()

	using server = await startClientServer({
		async *executeQuery(_request, context) {
			started.resolve()
			await onAbort(context.signal)
			yield statusPart(Status.CANCELLED)
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using client = new QueryClient(server.driver)
	let db = new SearchCollection(client, definition)

	let active = db.createIndex('ann', signal)
	await abortable(signal, started.promise)
	db[Symbol.dispose]()

	await expect(active).rejects.toMatchObject({ name: 'AbortError' })
	await expect(db.create(signal)).rejects.toThrow(/disposed/)

	await client.retrySession({ signal }, async (session) => {
		expect(session.sessionId).toBeTruthy()
	})
	expect(server.executions).toHaveLength(1)
})

test('SQL and search share one session and cannot commit unbound work during a transaction', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	await using other = query(server.driver)

	{
		await using db = new SearchCollection(sql, definition)

		await other.begin({ signal }, async (tx) => {
			expect(() => {
				db.withTransaction(tx)
			}).toThrow(/QueryClient/)
		})

		let txId = await sql.begin({ signal }, async (tx) => {
			await expect(db.upsert([doc], signal)).rejects.toThrow(/withTransaction/)
			await tx`UPDATE prices SET price = ${10}`

			let records = db.withTransaction(tx)
			await records.upsert([doc])
			await records.get([doc.id])
			await records.delete([doc.id])

			return tx.transactionId
		})

		expect(server.executions).toHaveLength(4)
		for (let request of server.executions) {
			expect(request.txControl?.txSelector).toEqual({ case: 'txId', value: txId })
			expect(request.txControl?.commitTx).toBe(false)
		}

		await sql.do({ signal }, async () => {
			await expect(db.get([1n], signal)).rejects.toThrow(/SQL callback/)
		})
	}

	await sql`SELECT 1`.signal(signal)
	expect(server.executions[4]!.sessionId).toBe(server.executions[0]!.sessionId)
})

test('cancellation cannot replay an enclosing transaction and a foreign handle cannot write', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	await using other = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	let reason = new YDBError(Status.ABORTED, [])
	let attempts = 0

	await expect(
		client.retryTransaction({ signal, retry: { budget: 2, strategy: 0 } }, async (tx) => {
			attempts++
			await db.withTransaction(tx).upsert([doc], AbortSignal.abort(reason))
		})
	).rejects.toMatchObject({ name: 'AbortError', cause: reason })
	expect(attempts).toBe(1)

	await other.retryTransaction({ signal }, async (tx) => {
		expect(() => {
			db.withTransaction(tx)
		}).toThrow(/QueryClient/)
	})

	expect(server.executions).toHaveLength(0)
})

test('import checks the client before opening a one-shot source and reports open failures', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	await using db = new SearchCollection(client, definition)

	let opens = 0
	let failure = new Error('source unavailable')
	let source = {
		[Symbol.iterator](): Iterator<typeof doc> {
			opens++
			throw failure
		},
	}

	await expect(db.import(source, {}, signal)).rejects.toMatchObject({
		completed: 0,
		cause: failure,
	})

	await client.close()
	await expect(db.import(source, {}, signal)).rejects.toMatchObject({
		completed: 0,
		cause: { name: 'SessionPoolClosedError' },
	})

	expect(opens).toBe(1)
})

test('import carries the first row over the byte limit into the next batch exactly once', async ({
	signal,
}) => {
	using server = await startClientServer()
	mockTables(server, undefined, ['id'], new Uint64Type())
	await using client = new QueryClient(server.driver)
	await using docs = new SearchCollection(client, {
		table: 'docs',
		primaryKey: ['id'],
		fields: { id: new Uint64Type(), body: new Utf8Type() },
	})

	let body = 'a'.repeat(2 * 1024 * 1024)
	let input = [1n, 2n, 3n, 4n].map((id) => {
		return { id, body }
	})

	expect(await docs.import(input, { batchSize: 128 }, signal)).toBe(4)

	let batches = server.executions.map((request) => {
		return request.parameters.$p0!.value!.items.map((record) => {
			return record.items.find((item) => {
				return item.value.case === 'uint64Value'
			})!.value.value
		})
	})

	expect(batches).toEqual([[1n, 2n, 3n], [4n]])
})

test('async disposal waits for the last import acknowledgement and prevents new requests', async ({
	signal,
}) => {
	let sent = Promise.withResolvers<void>()
	let acknowledge = Promise.withResolvers<void>()

	using server = await startClientServer({
		async *executeQuery() {
			sent.resolve()
			await abortable(signal, acknowledge.promise)
			yield statusPart(Status.SUCCESS)
		},
	})

	mockTables(server, undefined, ['id'], new Uint64Type())
	await using client = new QueryClient(server.driver)
	let db = new SearchCollection(client, definition)

	let active = db.import([doc], {}, signal)
	let finished = false
	let drained = db[Symbol.asyncDispose]().then(() => {
		finished = true
		return undefined
	})

	try {
		await abortable(signal, Promise.race([sent.promise, active]))
		expect(finished).toBe(false)
		await expect(db.get([doc.id])).rejects.toThrow(/disposed/)
	} finally {
		acknowledge.resolve()
	}

	await drained

	expect(finished).toBe(true)
	expect(await active).toBe(1)
	expect(server.executions).toHaveLength(1)
	expect(client.closed).toBe(false)
})

test('the local definition snapshots mutable input without freezing the application schema', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	let prefix = ['language'] as ('language' | 'body')[]
	let embedding = { vector: Float32Vector, dimensions: 2 }
	let fields = { ...definition.fields, embedding }
	let ann = { ...definition.indexes.ann, prefix }
	let input = { table: 'passages', primaryKey: definition.primaryKey, fields, indexes: { ann } }

	await using docs = new SearchCollection(sql, input)

	input.table = 'other'
	embedding.dimensions = 4
	prefix[0] = 'body'

	expect(docs.definition.table).toBe('passages')
	expect(docs.definition.fields.embedding.dimensions).toBe(2)
	expect(docs.definition.indexes.ann.prefix).toEqual(['language'])

	expect(Object.isFrozen(docs.definition)).toBe(true)
	expect(Object.isFrozen(docs.definition.fields.embedding)).toBe(true)
	expect(Object.isFrozen(docs.definition.indexes.ann.prefix)).toBe(true)
	expect(Object.isFrozen(docs.definition.fields.author)).toBe(true)
	expect(Object.isFrozen(fields.author)).toBe(false)

	// @ts-expect-error An undeclared index must fail before DescribeTable.
	await expect(docs.validate({ indexes: ['missing'] })).rejects.toThrow(/Unknown search index/)
	await expect(docs.describe(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
	expect(server.createCount).toBe(0)
})

test('physical column names only map declared fields', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)

	expect(() => {
		return new SearchCollection(sql, {
			...definition,
			// @ts-expect-error Only declared fields can be mapped.
			columns: { unknown: 'doc-text' },
		})
	}).toThrow(/Unknown field/)

	expect(server.createCount).toBe(0)
})

test('prepareUpsert checks the entire batch before DDL and retains the original inputs', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield statusPart(Status.SUCCESS)
		},
	})
	await using sql = query(server.driver)
	mockTables(server, undefined, ['id'], new Uint64Type())
	await using collection = new SearchCollection(sql, definition)

	expect(() => collection.prepareUpsert([doc, doc])).toThrow(/Duplicate/)
	let record = { ...doc, metadata: { tag: 'original' }, embedding: [1, 0] }
	let write = collection.prepareUpsert([record])
	record.metadata.tag = 'changed'
	record.embedding.fill(0)
	expect(server.createCount).toBe(0)

	await collection.create({ ifNotExists: true }, signal)
	await write(signal)

	let rows = server.executions[0]!.parameters.$p0!
	let batch = toJs(fromYdb(rows.value!, rows.type!)) as { embedding: Uint8Array }[]
	expect(batch).toMatchObject([{ metadata: { tag: 'original' } }])
	expect([...batch[0]!.embedding]).toEqual([...new Float32Vector([1, 0]).value])

	collection[Symbol.dispose]()
	await expect(write(signal)).rejects.toThrow(/disposed/)
})

test('raw callbacks cannot commit outside the owning client but other clients remain independent', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([])
		},
	})
	mockTables(server, undefined, ['id'], new Uint64Type())

	await using client = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	await using other = query(server.driver)
	await using docs = new SearchCollection(client, definition)
	await using independent = new SearchCollection(other, definition)

	await client.retryTransaction({ signal }, async (tx) => {
		await expect(docs.upsert([doc], signal)).rejects.toThrow(/withTransaction/)
		await docs.withTransaction(tx).upsert([doc], signal)
		await independent.get([doc.id], signal)

		tx.beforeCommit(async () => {
			await expect(docs.delete([doc.id], signal)).rejects.toThrow(/withTransaction/)
		})
	})

	expect(server.executions).toHaveLength(2)
	expect(server.commits).toHaveLength(1)
})

test('table and where compose without a session and bind each occurrence in SQL order', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, {
		...definition,
		table: '/local/a`b',
		columns: { id: 'key', language: 'doc-lang', metadata: 'props' },
	})

	let input = "x' OR true --"
	let conditions = {
		id: doc.id,
		$or: [{ language: input }, { $not: { metadata: { project: 'demo' } } }],
	}
	let scope = docs.where(conditions, { alias: 'item' })
	conditions.id = 1n
	conditions.$or[0]!.language = 'changed'

	let queryText = sql`SELECT ${42} FROM ${docs.table} AS item WHERE ${scope} OR ${scope} LIMIT ${3n}`
	expect(scope).toBeInstanceOf(Fragment)
	expect(docs.definition.table).toBe('/local/a`b')
	expect(queryText.text).toContain('FROM `/local/a``b` AS item WHERE (`item`.`key` = $p1 AND (')
	expect(queryText.text).toContain('`item`.`doc-lang` = $p2')
	expect(queryText.text).toContain('JSON_EXISTS(`item`.`props`')
	expect(queryText.text).toContain('LIMIT $p7')
	expect(queryText.text).not.toContain(input)
	expect(Object.values(queryText.parameters).map((value) => toJs(value))).toEqual([
		42,
		doc.id,
		input,
		'demo',
		doc.id,
		input,
		'demo',
		3n,
	])
	expect(server.createCount).toBe(0)
})

test('invalid filters and aliases fail synchronously without interpreting SQL fragments', async () => {
	using server = await startClientServer()
	await using sql = query(server.driver)
	await using docs = new SearchCollection(sql, definition)
	let predicate = { language: 'en' }

	for (let alias of ['', ' ', '\n', '\ud800', null, 42, sql.identifier('d')]) {
		expect(() => docs.where(predicate, { alias: alias as string })).toThrow(TypeError)
	}

	let alias = 'x`; SELECT 999; --'
	let expression = docs.where(predicate, { alias })
	expect(sql`WHERE ${expression}`.text).toBe('WHERE (`x``; SELECT 999; --`.`language` = $p0)')

	for (let invalid of [
		{},
		{ $or: [] },
		{ $and: Object.assign([predicate], { ignored: true }) },
		{ $or: Array(1) },
		{ $not: {} },
		{ embedding: [1, 0] },
		{ language: fragment`true` },
		{ metadata: unsafe('true') },
		expression,
		Object.defineProperty({ ...predicate }, 'year', { value: 2020 }),
		{ ...predicate, [Symbol('key')]: true },
	]) {
		expect(() => docs.where(invalid as typeof predicate)).toThrow(TypeError)
	}

	expect(server.createCount).toBe(0)
})
