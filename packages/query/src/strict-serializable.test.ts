import { expect, test } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { CommitTransactionResponseSchema, ExecuteQueryResponsePartSchema } from '@ydbjs/api/query'
import { Driver } from '@ydbjs/core'
import { CommitError, type YDBError } from '@ydbjs/error'
import { RpcError, Status as RpcStatus } from '@ydbjs/grpc'

import { resultPart, startClientServer, statusPart } from './client.fixtures.ts'
import {
	QueryClient,
	type QueryStream,
	type Transaction,
	type TransactionOptions,
	query,
} from './index.ts'

let isolation = 'strictSerializableReadWrite' as const
let write = 'UPSERT INTO t (id) VALUES (1)'
let position = { planStep: 9007199254740993n, txId: 18446744073709551615n }

function timestampPart(commitTimestamp = position) {
	return create(ExecuteQueryResponsePartSchema, { status: Status.SUCCESS, commitTimestamp })
}

test.for(['begin', 'transaction'] as const)(
	'sql.%s preserves the callback result and exposes the timestamp on the original promise',
	async (method, { signal }) => {
		using server = await startClientServer({
			commitTransaction() {
				return create(CommitTransactionResponseSchema, {
					status: Status.SUCCESS,
					commitTimestamp: position,
				})
			},
		})
		await using sql = query(server.driver)
		let result = { saved: true }
		let op = sql[method]({ isolation, signal }, async (tx) => {
			await tx(write)
			return result
		})

		expect(op).toBeInstanceOf(Promise)
		expect(op.commitTimestamp()).toBeUndefined()
		expect(await op).toBe(result)
		expect(op.commitTimestamp()).toMatchObject(position)
		expect(server.begins[0]?.txSettings?.txMode.case).toBe(isolation)
	}
)

test('retryTransaction returns the result and timestamp of the committed attempt', async ({
	signal,
}) => {
	let commits = 0
	using server = await startClientServer({
		commitTransaction() {
			if (++commits === 1)
				return create(CommitTransactionResponseSchema, { status: Status.ABORTED })
			return create(CommitTransactionResponseSchema, {
				status: Status.SUCCESS,
				commitTimestamp: position,
			})
		},
	})
	await using client = new QueryClient(server.driver)
	let attempts: Transaction[] = []
	let op = client.retryTransaction(
		{ isolation, signal, retry: { budget: 2, strategy: 0 } },
		async (tx) => {
			attempts.push(tx)
			await tx.execute(write)
			return tx.transactionId
		}
	)
	expect(op).toBeInstanceOf(Promise)
	expect(op.commitTimestamp?.()).toBeUndefined()
	expect(await op).toBe(server.commits[1]?.txId)
	expect(attempts.map((tx) => tx.isolation)).toEqual([isolation, isolation])
	expect(op.commitTimestamp?.()).toMatchObject(position)
	expect(attempts[0]?.commitTimestamp).toBeUndefined()
	expect(attempts[1]?.commitTimestamp).toBe(op.commitTimestamp?.())
})

test('tagged transactions retain their own commit position through an async client override', async ({
	signal,
}) => {
	type Callback<T> = (tx: Transaction, signal: AbortSignal) => Promise<T>
	class WrappedClient extends QueryClient {
		calls = 0
		override async retryTransaction<T>(
			options: TransactionOptions | Callback<T>,
			callback?: Callback<T>
		): Promise<T> {
			this.calls++
			return typeof options === 'function'
				? super.retryTransaction(options)
				: super.retryTransaction(options, callback!)
		}
	}

	let commits = 0
	using server = await startClientServer({
		commitTransaction() {
			if (++commits === 1)
				return create(CommitTransactionResponseSchema, { status: Status.ABORTED })
			return create(CommitTransactionResponseSchema, {
				status: Status.SUCCESS,
				commitTimestamp: { planStep: BigInt(commits), txId: position.txId },
			})
		},
	})
	let client = new WrappedClient(server.driver)
	await using sql = query(client)
	let first = sql.begin({ isolation, signal, retry: { budget: 2, strategy: 0 } }, async (tx) => {
		await tx(write)
		return tx.transactionId
	})
	expect(await first).toBe(server.commits[1]?.txId)
	let second = sql.transaction({ isolation, signal }, async (tx) => tx(write))
	await second
	expect(client.calls).toBe(2)
	expect(first.commitTimestamp()?.planStep).toBe(2n)
	expect(second.commitTimestamp()?.planStep).toBe(3n)
})

test('a rejected commit has no timestamp', async ({ signal }) => {
	using server = await startClientServer({
		commitTransaction() {
			return create(CommitTransactionResponseSchema, { status: Status.PRECONDITION_FAILED })
		},
	})
	await using sql = query(server.driver)
	let op = sql.begin({ isolation, signal }, async (tx) => tx(write))
	await expect(op).rejects.toBeInstanceOf(CommitError)
	expect(op.commitTimestamp()).toBeUndefined()
})

test('a close hook failure preserves the confirmed commit position', async ({ signal }) => {
	using server = await startClientServer({
		commitTransaction() {
			return create(CommitTransactionResponseSchema, {
				status: Status.SUCCESS,
				commitTimestamp: position,
			})
		},
	})
	await using sql = query(server.driver)
	let failure = new Error('close failed')
	let op = sql.begin({ isolation, signal }, async (tx) => {
		tx.onClose(() => {
			throw failure
		})
		await tx(write)
	})
	await expect(op).rejects.toMatchObject({ committed: true, cause: failure })
	expect(op.commitTimestamp()).toMatchObject(position)
	expect(server.commits).toHaveLength(1)
})

test('a successful read-only transaction can omit the timestamp', async ({ signal }) => {
	using server = await startClientServer()
	await using client = new QueryClient(server.driver)
	let op = client.retryTransaction({ signal, isolation }, (tx) => tx.execute('SELECT 1'))
	await op
	expect(op.commitTimestamp?.()).toBeUndefined()
})

test('stream.summary exposes a commit timestamp only after the last part', async ({ signal }) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield resultPart([1])
			yield timestampPart()
		},
	})
	await using client = new QueryClient(server.driver)
	await client.retrySession({ signal }, async (session) => {
		let stream = session.stream(write + '; SELECT 1', {}, { isolation })
		expect((await stream.next()).done).toBe(false)
		expect(stream.summary).toBeUndefined()
		expect((await stream.next()).done).toBe(true)
		expect(stream.summary?.commitTimestamp).toMatchObject(position)
	})
})

test.for([Status.SUCCESS, Status.BAD_REQUEST])(
	'a trailing status %i discards earlier timestamps',
	async (status, { signal }) => {
		using server = await startClientServer({
			async *executeQuery() {
				yield timestampPart()
				yield statusPart(status)
			},
		})
		await using client = new QueryClient(server.driver)
		let stream: QueryStream | undefined
		let op = client.retrySession({ signal }, async (session) => {
			stream = session.stream(write, {}, { isolation })
			await stream.next()
		})
		let outcome = await op.then(
			() => Status.SUCCESS,
			(error: YDBError) => error.code
		)
		expect(outcome).toBe(status)
		expect(stream?.summary?.commitTimestamp).toBeUndefined()
	}
)

test('a metadata failure cannot publish a timestamp before gRPC confirms success', async ({
	signal,
}) => {
	using server = await startClientServer({
		async *executeQuery() {
			yield timestampPart()
			throw new RpcError(RpcStatus.INVALID_ARGUMENT, 'stream failed')
		},
	})
	await using sql = query(server.driver)
	let statement = sql(write).isolation(isolation).signal(signal)
	statement.on('metadata', () => {
		throw new Error('listener failed')
	})
	await expect(Promise.resolve(statement)).rejects.toMatchObject({
		code: RpcStatus.INVALID_ARGUMENT,
	})
	expect(statement.commitTimestamp()).toBeUndefined()
})

test('execute compares immutable uint64 positions only within one driver', async ({ signal }) => {
	let commitTimestamp = position
	using server = await startClientServer({
		async *executeQuery() {
			yield timestampPart(commitTimestamp)
		},
	})
	using other = new Driver(server.driver.cs.href, { 'ydb.sdk.enable_discovery': false })
	await using client = new QueryClient(server.driver)
	await using another = new QueryClient(other)
	async function commit(source: QueryClient) {
		let result = await source.retrySession({ signal }, (session) =>
			session.execute(write, {}, { isolation })
		)
		return result.commitTimestamp!
	}

	let first = await commit(client)
	expect(first).toMatchObject(position)
	expect(Object.isFrozen(first)).toBe(true)
	expect(first.compare(first)).toBe(0)
	commitTimestamp = { planStep: position.planStep + 1n, txId: 1n }
	let next = await commit(client)
	expect(first.compare(next)).toBeLessThan(0)
	commitTimestamp = { planStep: next.planStep, txId: 2n }
	expect((await commit(client)).compare(next)).toBeGreaterThan(0)
	let foreign = await commit(another)
	expect(() => first.compare(foreign)).toThrow('same Driver')
})
