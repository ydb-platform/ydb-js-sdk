import { randomUUID } from 'node:crypto'
import { FakeEmbeddings } from '@langchain/core/utils/testing'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { expect, inject, test } from 'vitest'

import { YDBVectorStore } from '../src/index.ts'

test.for(['before first use', 'after first use'] as const)(
	'preserves a row inserted by another store after explicit drop %s',
	async (when, { signal }) => {
		using driver = new Driver(inject('connectionString'))
		await driver.ready(signal)
		let table = 'langchain_reuse_' + randomUUID().replaceAll('-', '')
		let embed = new FakeEmbeddings()
		await using first = new YDBVectorStore(embed, { driver, table, dropExistingTable: true })
		await using other = new YDBVectorStore(embed, { driver, table })
		await using inspect = query(driver)
		let name = inspect.identifier(table)
		let add = (store: YDBVectorStore, id: string) =>
			store.addVectors([[1, 0]], [{ id, pageContent: id, metadata: {} }])
		try {
			if (when === 'after first use') await add(first, 'old')
			await first.drop()
			await add(other, 'witness')
			await add(first, 'new')
			expect(await inspect`SELECT id FROM ${name} ORDER BY id`.signal(signal)).toEqual([
				[{ id: 'new' }, { id: 'witness' }],
			])
		} finally {
			await inspect`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(5_000))
		}
	}
)

test('preserves rows rebuilt after the initial DROP succeeds and CREATE fails', async ({
	signal,
}) => {
	using worker = new Driver(inject('connectionString'))
	using observer = new Driver(inject('connectionString'))
	await Promise.all([worker.ready(signal), observer.ready(signal)])
	let table = 'langchain_create_' + randomUUID().replaceAll('-', '')
	let embed = new FakeEmbeddings()
	await using inspect = query(observer)
	let name = inspect.identifier(table)
	await using first = new YDBVectorStore(embed, {
		driver: worker,
		table,
		dropExistingTable: true,
	})
	await using other = new YDBVectorStore(embed, { driver: observer, table })
	let failure = new Error('schema creation unavailable')
	let executeCalls = 0
	let createClient = worker.createClient.bind(worker)
	worker.createClient = (service, ...target) =>
		new Proxy(createClient(service, ...target), {
			get(rpc, key) {
				let method = Reflect.get(rpc, key)
				if (key !== 'executeQuery') return method
				return (...args: unknown[]) => {
					// The DROP reached YDB. Fail the next ExecuteQuery (CREATE) before dispatch.
					if (++executeCalls === 2) throw failure
					return Reflect.apply(method, rpc, args)
				}
			},
		})
	try {
		await inspect`CREATE TABLE ${name} (id Utf8, PRIMARY KEY (id))`.signal(signal)
		let doc = (id: string) => ({ id, pageContent: id, metadata: {} })
		await expect(first.addVectors([[1, 0]], [doc('first')])).rejects.toBe(failure)
		await other.addVectors([[1, 0]], [doc('witness')])
		await first.addVectors([[1, 0]], [doc('new')])
		expect(await inspect`SELECT id FROM ${name} ORDER BY id`.signal(signal)).toEqual([
			[{ id: 'new' }, { id: 'witness' }],
		])
	} finally {
		await inspect`DROP TABLE IF EXISTS ${name}`.signal(AbortSignal.timeout(5_000))
	}
})
