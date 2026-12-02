import { randomUUID } from 'node:crypto'
import { expect, inject, test, vi } from 'vitest'

import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { TopicServiceDefinition } from '@ydbjs/api/topic'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { TopicWriter, topic } from '@ydbjs/topic'
import type { TopicTxReader } from '@ydbjs/topic/reader'

type Method = 'updateOffsetsInTransaction' | 'commitTransaction'

function interceptSuccessfulReply(driver: Driver, method: Method, drop: () => never) {
	let createClient = driver.createClient.bind(driver)
	driver.createClient = (service, ...target) => {
		let client = createClient(service, ...target)
		if (!Object.hasOwn(service, method)) return client

		// Forward the RPC to YDB and hide only its successful reply from the transaction.
		let call = Reflect.get(client, method) as (...args: unknown[]) => Promise<{
			status?: StatusIds_StatusCode
			operation?: { status: StatusIds_StatusCode }
		}>
		return Object.defineProperty(Object.create(client) as typeof client, method, {
			async value(...args: unknown[]) {
				let reply = await Reflect.apply(call, client, args)
				let status = method === 'commitTransaction' ? reply.status : reply.operation?.status
				if (status === StatusIds_StatusCode.SUCCESS) drop()
				return reply
			},
		})
	}
}

async function firstOffset(reader: Pick<TopicTxReader, 'read'>, signal: AbortSignal) {
	for await (let batch of reader.read({ limit: 1, signal })) {
		if (batch.length) return batch[0]!.offset
	}
	throw new Error('Topic reader closed without a message')
}

test.for([
	{ method: 'updateOffsetsInTransaction', durable: 0n },
	{ method: 'commitTransaction', durable: 1n },
] as const)(
	'losing a successful $method reply keeps SQL and consumer progress atomic',
	async ({ method, durable }, { signal }) => {
		let endpoint = inject('connectionString')
		using worker = new Driver(endpoint, { 'ydb.sdk.enable_discovery': false })
		using observer = new Driver(endpoint, { 'ydb.sdk.enable_discovery': false })
		await Promise.all([worker.ready(signal), observer.ready(signal)])
		await using write = query(worker)
		await using inspect = query(observer)
		let suffix = randomUUID().replaceAll('-', '')
		let path = 'reply_loss_topic_' + suffix
		let table = inspect.identifier('reply_loss_rows_' + suffix)
		let admin = observer.createClient(TopicServiceDefinition)
		let creation = await admin.createTopic(
			{
				path,
				partitioningSettings: { minActivePartitions: 1n, maxActivePartitions: 1n },
				consumers: [{ name: 'consumer' }],
			},
			{ signal }
		)
		expect(creation.operation?.status).toBe(StatusIds_StatusCode.SUCCESS)
		try {
			await inspect`CREATE TABLE ${table} (id Uint64 NOT NULL, n Int64, PRIMARY KEY (id))`.signal(
				signal
			)
			try {
				await inspect`UPSERT INTO ${table} (id, n) VALUES (1ul, 0l)`.signal(signal)
				using writer = new TopicWriter(observer, { topic: path })
				writer.write(Buffer.from('first'))
				writer.write(Buffer.from('second'))
				await writer.close(signal)

				let fault = new Error('successful ' + method + ' reply withheld')
				let drop = vi.fn((): never => {
					throw fault
				})
				interceptSuccessfulReply(worker, method, drop)
				let attempts = 0
				let transaction = write.transaction({ idempotent: false, signal }, async (tx) => {
					attempts++
					await tx`UPDATE ${table} SET n = n + 1l WHERE id = 1ul`.signal(signal)
					let reader = topic(worker).createTxReader(tx, {
						topic: path,
						consumer: 'consumer',
					})
					expect(await firstOffset(reader, signal)).toBe(0n)
				})

				await expect(transaction).rejects.toBe(fault)
				expect(drop).toHaveBeenCalledTimes(1)
				expect(attempts).toBe(1)

				let rows = await inspect`SELECT n FROM ${table} WHERE id = 1ul`.signal(signal)
				expect(rows).toEqual([[{ n: durable }]])
				using verification = topic(observer).createReader({
					topic: path,
					consumer: 'consumer',
				})
				expect(await firstOffset(verification, signal)).toBe(durable)
			} finally {
				await inspect`DROP TABLE ${table}`.signal(AbortSignal.timeout(5_000))
			}
		} finally {
			await admin.dropTopic({ path }, { signal: AbortSignal.timeout(5_000) })
		}
	}
)
