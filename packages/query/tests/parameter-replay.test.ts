import { create } from '@bufbuild/protobuf'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { type ExecuteQueryResponsePart, ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { Bytes } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'
import { expect, inject, test } from 'vitest'

function retryAfterFirstEcho(driver: Driver) {
	let echoes: number[][] = []
	let createClient = driver.createClient.bind(driver)
	driver.createClient = (service, ...target) => {
		let client = createClient(service, ...target)
		if (!Object.hasOwn(service, 'executeQuery')) return client

		// YDB echoes the bytes it received. Only the first result is withheld to force a retry.
		let execute = Reflect.get(client, 'executeQuery') as (
			...args: unknown[]
		) => AsyncIterable<ExecuteQueryResponsePart>
		return Object.defineProperty(Object.create(client) as typeof client, 'executeQuery', {
			async *value(...args: unknown[]) {
				for await (let part of execute.apply(client, args)) {
					let field = part.resultSet?.rows[0]?.items[0]?.value
					if (field?.case === 'bytesValue') {
						echoes.push(Array.from(field.value))
						if (echoes.length === 1) {
							yield create(ExecuteQueryResponsePartSchema, { status: Status.ABORTED })
							continue
						}
					}
					yield part
				}
			},
		})
	}
	return echoes
}

test.for(['interpolated Value', 'named JavaScript record'])(
	'standalone tagged execution replays the original nested bytes from a %s',
	async (binding, { signal }) => {
		using driver = new Driver(inject('connectionString'), { 'ydb.sdk.enable_discovery': false })
		let echoes = retryAfterFirstEcho(driver)
		await using sql = query(driver)
		let buffer = Buffer.from([0, 1, 2, 0])
		let view = buffer.subarray(1, 3)
		let statement =
			binding === 'interpolated Value'
				? sql`SELECT ${new Struct({ payload: new Bytes(view) })}.payload AS payload`
				: sql`SELECT $p0.payload AS payload`.parameter('p0', { payload: view })
		statement.signal(signal)
		statement.on('retry', () => {
			view.fill(8)
			let name = binding === 'interpolated Value' ? 'ydbjs_p0' : 'p0'
			statement.parameter(name, new Struct({ payload: new Bytes(Buffer.from([9])) }))
		})

		view[0] = 3
		statement.execute()
		view.fill(7)
		await statement
		expect(echoes).toEqual([
			[3, 2],
			[3, 2],
		])
	}
)
