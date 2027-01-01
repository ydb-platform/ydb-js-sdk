import type { ChatHistory, Message } from '@n8n/ai-node-sdk'
import { QueryClient, identifier } from '@ydbjs/query'
import { List } from '@ydbjs/value/list'
import { Int64, Text } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'
import type {
	INodeType,
	INodeTypeDescription,
	ISupplyDataFunctions,
	SupplyData,
} from 'n8n-workflow'

import { connect, operationSignal, ydbMethods, ydbNode } from './connection.js'

function key(value: unknown, label: string) {
	if (typeof value !== 'string' || !value.trim())
		throw new TypeError(`Specify a non-empty ${label}.`)
	return value
}

function count(value: unknown, min: number, max: number, label: string) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw new RangeError(`${label} must be an integer from ${min} to ${max}.`)
	}
	return value
}

export class YdbChatMemory implements INodeType {
	description: INodeTypeDescription = {
		...ydbNode,
		name: 'ydbChatMemory',
		displayName: 'YDB Chat Memory',
		description: 'Keep a window of chat history in YDB across workflow executions',
		defaults: { name: 'YDB Chat Memory' },
		group: ['transform'],
		inputs: [],
		outputs: ['ai_memory'],
		outputNames: ['Memory'],
		properties: [
			{
				displayName: 'Session ID',
				name: 'sessionId',
				type: 'string',
				required: true,
				default: '={{ $json.sessionId }}',
			},
			{
				displayName: 'Application',
				name: 'application',
				type: 'string',
				required: true,
				default: '={{ $workflow.id }}',
			},
			{
				displayName: 'Tenant',
				name: 'tenant',
				type: 'string',
				required: true,
				default: 'default',
			},
			{
				displayName: 'Table',
				name: 'table',
				type: 'string',
				required: true,
				noDataExpression: true,
				default: 'n8n_chat_history',
			},
			{
				displayName: 'Create Table If Missing',
				name: 'createTable',
				type: 'boolean',
				default: true,
			},
			{
				displayName: 'Context Window Length',
				name: 'windowSize',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 1000 },
				default: 10,
				description: 'Maximum number of previous input and response pairs',
			},
			{
				displayName: 'Retention (Seconds)',
				name: 'ttl',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 2147483647 },
				default: 0,
				description: 'How long to keep new messages. Set to 0 to keep them until cleared.',
			},
		],
	}
	methods = ydbMethods

	async supplyData(this: ISupplyDataFunctions, index: number): Promise<SupplyData> {
		let table = identifier(key(this.getNodeParameter('table', index), 'table name'))
		let scope = {
			application: key(this.getNodeParameter('application', index), 'application'),
			tenant: key(this.getNodeParameter('tenant', index), 'tenant'),
			session: key(this.getNodeParameter('sessionId', index), 'session ID'),
		}
		let windowSize = count(
			this.getNodeParameter('windowSize', index),
			1,
			1000,
			'Context window length'
		)
		let ttl = count(this.getNodeParameter('ttl', index), 0, 2147483647, 'Retention')
		let { WindowedChatMemory, supplyMemory } = await import('@n8n/ai-node-sdk')
		let signal = operationSignal(this)
		let driver = await connect(this, signal)
		let client: QueryClient | undefined
		async function closeFunction() {
			try {
				await client?.close()
			} finally {
				driver.close()
			}
		}
		try {
			let db = new QueryClient(driver)
			client = db
			if (this.getNodeParameter('createTable', index)) {
				await db.retrySession({ signal }, (session) =>
					session.execute(
						`CREATE TABLE IF NOT EXISTS ${table} (
						application Utf8 NOT NULL, tenant Utf8 NOT NULL, session_id Utf8 NOT NULL,
						position Int64 NOT NULL, content Utf8 NOT NULL, expires_at Timestamp,
						PRIMARY KEY (application, tenant, session_id, position)
					) WITH (TTL = Interval("PT0S") ON expires_at)`
					)
				)
			}
			let filter = 'application = $application AND tenant = $tenant AND session_id = $session'
			let visible = filter + ' AND (expires_at IS NULL OR expires_at > CurrentUtcTimestamp())'
			let options = () => ({ signal: operationSignal(this) })
			let history: ChatHistory = {
				async getMessages() {
					let result = await db.retrySession(options(), (session) =>
						session.execute<[{ content: string }]>(
							`SELECT content FROM ${table} WHERE ${visible} ORDER BY position DESC LIMIT $limit`,
							{ ...scope, limit: 2 * windowSize }
						)
					)
					return result.resultSets[0].rows
						.reverse()
						.map((row) => JSON.parse(row.content) as Message)
				},
				async addMessage(message) {
					await this.addMessages([message])
				},
				async addMessages(messages) {
					if (!messages.length) return
					let contents = messages.map((message) => new Text(JSON.stringify(message)))
					// Reserve consecutive positions and write the entire turn in one serializable transaction.
					await db.retryTransaction(options(), async (tx) => {
						let last = await tx.execute<[{ position: bigint }]>(
							`SELECT position FROM ${table} WHERE ${filter} ORDER BY position DESC LIMIT 1`,
							scope
						)
						let start = last.resultSets[0].rows[0]?.position ?? 0n
						let rows = new List(
							...contents.map(
								(content, i) =>
									new Struct({
										position: new Int64(start + BigInt(i + 1)),
										content,
									})
							)
						)
						await tx.execute(
							`INSERT INTO ${table} (application,tenant,session_id,position,content,expires_at)
							 SELECT $application,$tenant,$session,position,content,
							  IF($ttl = 0, NULL, CurrentUtcTimestamp() + DateTime::IntervalFromSeconds($ttl))
							 FROM AS_TABLE($rows)`,
							{ ...scope, ttl, rows }
						)
					})
				},
				async clear() {
					// Memory Manager implements Delete Last N by clearing and replaying the visible messages.
					await db.retryTransaction(options(), async (tx) => {
						let result = await tx.execute(
							`SELECT position FROM ${table} WHERE ${visible} LIMIT 1 OFFSET $window`,
							{ ...scope, window: windowSize * 2 }
						)
						if (result.resultSets[0]?.rows.length) {
							throw new Error(
								'History exceeds the context window. Increase it before clearing history with Chat Memory Manager.'
							)
						}
						await tx.execute(`DELETE FROM ${table} WHERE ${filter}`, scope)
					})
				},
			}
			return supplyMemory(this, new WindowedChatMemory(history, { windowSize }), {
				closeFunction,
			})
		} catch (error) {
			await closeFunction()
			throw error
		}
	}
}
