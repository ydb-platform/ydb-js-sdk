import { randomUUID } from 'node:crypto'
import { expect, inject, test } from 'vitest'
import { Driver } from '@ydbjs/core'
import { TopicServiceDefinition } from '@ydbjs/api/topic'
import { query } from '@ydbjs/query'
import { topic } from '@ydbjs/topic'

test('transaction precommit seals Topic delivery before staging consumer offsets', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
	await driver.ready(signal)
	let path = 'shared_offsets_' + randomUUID().replaceAll('-', '')
	let admin = driver.createClient(TopicServiceDefinition)
	await admin.createTopic(
		{
			path,
			partitioningSettings: { minActivePartitions: 1n, maxActivePartitions: 1n },
			consumers: [{ name: 'c' }],
		},
		{ signal }
	)
	try {
		let topics = topic(driver)
		let writer = topics.createWriter({ topic: path })
		try {
			writer.write(Buffer.from('first'))
			writer.write(Buffer.from('second'))
			await writer.close()
		} finally {
			writer.destroy()
		}
		await using sql = query(driver)
		await sql.transaction({ signal }, async (tx) => {
			let reader = topics.createTxReader(tx, { topic: path, consumer: 'c' })
			for await (let batch of reader.read({ limit: 1, signal })) {
				expect(batch.map((m) => m.offset)).toEqual([0n])
				break
			}
			let next = reader.read({ limit: 1, signal })[Symbol.asyncIterator]()
			tx.onCommit(async () => {
				expect((await next.next()).done).toBe(true)
			})
		})
		using reader = topics.createReader({ topic: path, consumer: 'c' })
		let offsets: Array<bigint | undefined> = []
		for await (let batch of reader.read({ limit: 1, signal })) {
			offsets = batch.map((m) => m.offset)
			break
		}
		expect(offsets).toEqual([1n])
	} finally {
		await admin.dropTopic({ path }, { signal: AbortSignal.timeout(5000) })
	}
})
