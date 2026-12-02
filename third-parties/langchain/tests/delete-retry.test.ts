import { randomUUID } from 'node:crypto'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { Driver } from '@ydbjs/core'
import { YDBError } from '@ydbjs/error'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

import { YDBVectorStore } from '../src/index.js'

test.for(['after invocation', 'between attempts'] as const)(
	'delete keeps its original IDs when the caller changes them %s',
	async (when, { signal }) => {
		let endpoint = inject('connectionString')
		using worker = new Driver(endpoint, { 'ydb.sdk.enable_discovery': false })
		using observer = new Driver(endpoint, { 'ydb.sdk.enable_discovery': false })
		await Promise.all([worker.ready(signal), observer.ready(signal)])
		await using inspect = query(observer)
		let table = 'lc_delete_retry_' + randomUUID().replaceAll('-', '')
		let name = inspect.identifier(table)
		await inspect`CREATE TABLE ${name} (id Utf8 NOT NULL, PRIMARY KEY (id))`.signal(signal)
		try {
			await inspect`UPSERT INTO ${name} (id) VALUES (${'a'}), (${'b'})`.signal(signal)
			let ids = ['a']
			let attempts = 0
			let createClient = worker.createClient.bind(worker)
			worker.createClient = (service, ...target) =>
				new Proxy(createClient(service, ...target), {
					get(rpc, key) {
						if (key === 'executeQuery' && ++attempts === 1) {
							// The first attempt has serialized its parameters. Reject it before YDB applies the DELETE.
							return () => {
								if (when === 'between attempts') ids[0] = 'b'
								throw new YDBError(Status.ABORTED, [])
							}
						}
						return Reflect.get(rpc, key)
					},
				})
			await using store = YDBVectorStore.fromExistingTable(new FakeEmbeddings(), {
				driver: worker,
				table,
			})
			let deletion = store.delete({ ids })
			if (when === 'after invocation') ids[0] = 'b'
			await deletion

			expect(attempts).toBe(2)
			expect(await inspect`SELECT id FROM ${name} ORDER BY id`.signal(signal)).toEqual([
				[{ id: 'b' }],
			])
		} finally {
			await inspect`DROP TABLE ${name}`.signal(AbortSignal.timeout(5000))
		}
	}
)
