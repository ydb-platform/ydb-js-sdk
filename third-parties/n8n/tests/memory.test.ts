import { randomUUID } from 'node:crypto'
import type { BaseListChatMessageHistory } from '@langchain/core/chat_history'
import { SystemMessage } from '@langchain/core/messages'
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import type { ISupplyDataFunctions } from 'n8n-workflow'
import { expect, inject, test } from 'vitest'

import { YdbChatMemory } from '../src/YdbChatMemory.node.js'

type Memory = {
	chatHistory: BaseListChatMessageHistory
	saveContext(input: { input: string }, output: { output: string }): Promise<void>
	loadMemoryVariables(
		data: object
	): Promise<{ chat_history: Array<{ content: Array<{ text: string }> }> }>
	clear(): Promise<void>
}

async function open(table: string, signal: AbortSignal, options: Record<string, unknown> = {}) {
	let parameters: Record<string, unknown> = {
		table,
		createTable: true,
		application: 'shop',
		tenant: 't1',
		sessionId: 'chat',
		ttl: 3600,
		windowSize: 2,
		...options,
	}

	let context = {
		getNodeParameter: (name: string) => parameters[name],
		getExecutionCancelSignal: () => signal,
		getCredentials: async () => ({
			auth: 'anonymous',
			connectionString: inject('connectionString'),
		}),
		addInputData: () => ({ index: 0 }),
		addOutputData() {},
		logAiEvent() {},
	} as unknown as ISupplyDataFunctions

	let { response, closeFunction } = await new YdbChatMemory().supplyData.call(context, 0)
	let memory = response as Memory

	return {
		history: memory.chatHistory,
		save: (value: string) => memory.saveContext({ input: value }, { output: 'reply ' + value }),
		async read() {
			return (await memory.loadMemoryVariables({})).chat_history.map(
				(message) => message.content[0]!.text
			)
		},
		clear: () => memory.clear(),
		async [Symbol.asyncDispose]() {
			await closeFunction!()
		},
	}
}

test('Chat Memory preserves hidden messages across Memory Manager writes and Chat Trigger reads', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'hidden_' + randomUUID().replaceAll('-', '')

	try {
		{
			await using manager = await open(table, signal)
			let hidden = new SystemMessage('Internal instructions')

			// Memory Manager sets the flag after constructing the message.
			hidden.additional_kwargs.hideFromUI = true

			await manager.history.addMessage(hidden)
			await manager.save('visible')
		}

		await using chat = await open(table, signal, { createTable: false })
		let messages = await chat.history.getMessages()

		expect(messages.map((message) => message.getType())).toEqual(['system', 'human', 'ai'])

		let visible = messages.filter((message) => !message.additional_kwargs.hideFromUI)
		expect(visible.map((message) => message.text)).toEqual(['visible', 'reply visible'])
	} finally {
		await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(AbortSignal.timeout(10000))
	}
})

test('Chat Memory rejects old records without visibility metadata', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'old_' + randomUUID().replaceAll('-', '')

	try {
		await using chat = await open(table, signal)
		let legacy = JSON.stringify({
			role: 'system',
			content: [{ type: 'text', text: 'Internal instructions' }],
		})

		await sql`INSERT INTO ${sql.identifier(table)} (application,tenant,session_id,position,content)
			VALUES ('shop'u,'t1'u,'chat'u,1l,${legacy})`.signal(signal)

		await expect(chat.history.getMessages()).rejects.toThrow('Unsupported chat history format')
	} finally {
		await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(AbortSignal.timeout(10000))
	}
})

test('Chat Memory reads the last turns after reconnect and clears only the selected tenant', async ({
	signal,
}) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'memory_' + randomUUID().replaceAll('-', '')
	let path = sql.identifier(table)

	try {
		{
			await using session = await open(table, signal)

			await session.save('first')
			await session.save('second')
			await session.save('third')
		}

		await using other = await open(table, signal, { tenant: 't2' })
		expect(await other.read()).toEqual([])
		await other.save('other')

		await using session = await open(table, signal, { createTable: false })
		expect(await session.read()).toEqual(['second', 'reply second', 'third', 'reply third'])
		await expect(session.clear()).rejects.toThrow('context window')

		await using all = await open(table, signal, { windowSize: 3 })
		expect(await all.read()).toHaveLength(6)

		await sql`UPDATE ${path} SET expires_at = Timestamp("2020-01-01T00:00:00Z") WHERE tenant = 't1' AND position > 4`.signal(
			signal
		)

		expect(await session.read()).toEqual(['first', 'reply first', 'second', 'reply second'])

		await session.clear()

		expect(await session.read()).toEqual([])
		expect(await other.read()).toEqual(['other', 'reply other'])
	} finally {
		await sql`DROP TABLE IF EXISTS ${path}`.signal(AbortSignal.timeout(10000))
	}
})

test('concurrent chat turns commit as adjacent pairs', async ({ signal }) => {
	using driver = new Driver(inject('connectionString'))
	await using sql = query(driver)
	let table = 'turns_' + randomUUID().replaceAll('-', '')

	try {
		await using a = await open(table, signal, { ttl: 0 })
		await using b = await open(table, signal, { ttl: 0 })

		await Promise.all([a.save('A'), b.save('B')])

		expect([
			['A', 'reply A', 'B', 'reply B'],
			['B', 'reply B', 'A', 'reply A'],
		]).toContainEqual(await a.read())
	} finally {
		await sql`DROP TABLE IF EXISTS ${sql.identifier(table)}`.signal(AbortSignal.timeout(10000))
	}
})
