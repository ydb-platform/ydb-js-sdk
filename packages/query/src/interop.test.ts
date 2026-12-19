import { expect, test } from 'vitest'

import { startClientServer } from './client.fixtures.ts'
import { QueryClient, query } from './index.ts'
import { inQueryScope, queryClientOf, transactionOf } from './interop.ts'

test('a SQL tag lends its existing pool and distinguishes independent query scopes', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver, { poolOptions: { maxSize: 1 } })
	let sql = query(client)
	await using other = query(server.driver)

	expect(queryClientOf(sql)).toBe(client)
	expect(inQueryScope(client)).toBe(false)
	await sql.do({ signal }, async () => {
		expect(inQueryScope(client)).toBe(true)
		expect(inQueryScope(queryClientOf(other))).toBe(false)
	})
	expect(inQueryScope(client)).toBe(false)
	expect(() => {
		queryClientOf(sql.bind(null))
	}).toThrow(/SQL tag/)
})

test('nested SQL callbacks retain the nearest scope of each client', async ({ signal }) => {
	using server = await startClientServer()
	await using a = query(server.driver, { poolOptions: { maxSize: 2 } })
	await using b = query(server.driver, { poolOptions: { maxSize: 1 } })
	let clientA = queryClientOf(a)
	let clientB = queryClientOf(b)
	let rollback = new Error('roll back A')

	await expect(
		a.begin({ signal }, async (outer) => {
			await b.do({ signal }, async () => {
				expect(inQueryScope(clientA)).toBe(true)
				expect(inQueryScope(clientB)).toBe(true)
				await b`SELECT 1`
				await a`UPDATE first SET value = 2`

				await a.begin({ signal }, async (inner) => {
					expect(inQueryScope(clientB)).toBe(true)
					await a`UPDATE second SET value = 3`
					expect(server.executions.at(-1)?.txControl?.txSelector.value).toBe(
						inner.transactionId
					)
				})
				await a`UPDATE first SET value = 4`
			})
			expect(inQueryScope(clientB)).toBe(false)
			expect(server.executions[0]!.txControl).toBeUndefined()
			for (let request of [server.executions[1]!, server.executions[3]!]) {
				expect(request.sessionId).toBe(outer.sessionId)
				expect(request.txControl?.txSelector.value).toBe(outer.transactionId)
			}
			throw rollback
		})
	).rejects.toMatchObject({ cause: rollback })
	expect(server.rollbacks).toHaveLength(1)
	expect(server.commits).toHaveLength(1)
	expect(inQueryScope(clientA)).toBe(false)
	expect(inQueryScope(clientB)).toBe(false)
})

test('the SQL transaction and a package share one attempt, including its rollback boundary', async ({
	signal,
}) => {
	using server = await startClientServer()
	await using sql = query(server.driver, { poolOptions: { maxSize: 1 } })
	let client = queryClientOf(sql)
	let failure = new Error('cancel both writes')

	await expect(
		sql.begin({ signal }, async (tx) => {
			let transaction = transactionOf(tx)
			expect(client.ownsTransaction(transaction)).toBe(true)
			expect(inQueryScope(client)).toBe(true)
			expect(() => {
				transactionOf(tx.bind(null))
			}).toThrow(/transaction tag/)
			await tx`UPDATE first`
			await transaction.execute('UPDATE second')
			throw failure
		})
	).rejects.toMatchObject({ cause: failure })
	expect(server.executions).toHaveLength(2)
	expect(server.rollbacks).toHaveLength(1)
	for (let request of server.executions) {
		expect(request.sessionId).toBe(server.rollbacks[0]!.sessionId)
		expect(request.txControl?.txSelector).toEqual({
			case: 'txId',
			value: server.rollbacks[0]!.txId,
		})
	}
	expect(server.commits).toHaveLength(0)
})
