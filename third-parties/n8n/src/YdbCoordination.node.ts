import { abortable, linkSignals } from '@ydbjs/abortable'
import { CoordinationSession } from '@ydbjs/coordination'
import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow'

import { connect, linkOperation, ydbMethods, ydbNode } from './connection.js'

async function acquire(
	session: CoordinationSession,
	key: string,
	mutex: boolean,
	waitMs: number,
	signal: AbortSignal
) {
	if (!waitMs) {
		return mutex
			? await session.mutex(key).tryLock(signal)
			: await session.semaphore(key).tryAcquire({}, signal)
	}

	let timeout = AbortSignal.timeout(waitMs)
	using wait = linkSignals(signal, timeout)

	try {
		return mutex
			? await session.mutex(key).lock(wait.signal)
			: await session.semaphore(key).acquire({}, wait.signal)
	} catch (error) {
		signal.throwIfAborted()

		if (timeout.aborted && error === timeout.reason) {
			return null
		}

		throw error
	}
}

export class YdbCoordination implements INodeType {
	methods = ydbMethods

	description: INodeTypeDescription = {
		...ydbNode,
		icon: 'file:../icons/coordination.svg',
		name: 'ydbCoordination',
		displayName: 'YDB Coordination',
		description: 'Run a short sub-workflow under a YDB mutex or semaphore',
		group: ['transform'],
		defaults: { name: 'YDB Coordination' },
		inputs: ['main'],
		outputs: ['main', 'main'],
		outputNames: ['Result', 'Busy'],
		properties: [
			{
				displayName: 'Coordination Node Path',
				name: 'path',
				type: 'string',
				required: true,
				default: '',
				placeholder: '/local/jobs',
				noDataExpression: true,
			},
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				default: 'mutex',
				noDataExpression: true,
				options: [
					{
						name: 'Mutex',
						value: 'mutex',
						description: 'Run one sub-workflow at a time for this key',
					},
					{
						name: 'Semaphore',
						value: 'semaphore',
						description: 'Use one slot of a preconfigured semaphore',
					},
				],
			},
			{
				displayName: 'Key',
				name: 'key',
				type: 'string',
				required: true,
				default: '',
				description: 'One shared key for the entire input batch',
			},
			{
				displayName: 'Maximum Wait (ms)',
				name: 'waitMs',
				type: 'number',
				default: 0,
				noDataExpression: true,
				typeOptions: { minValue: 0, maxValue: 300000 },
				description:
					'Send the batch to Busy if the resource stays occupied. Zero tries once.',
			},
			{
				displayName: 'Sub-Workflow ID',
				name: 'workflowId',
				type: 'string',
				required: true,
				default: '',
				noDataExpression: true,
				description:
					'Run once for the input batch. Use a short workflow without Wait or other suspension points.',
			},
		],
	}

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let items = this.getInputData()

		if (!items.length) {
			return [[], []]
		}

		let path = this.getNodeParameter('path', 0)
		let key = this.getNodeParameter('key', 0)
		let resource = this.getNodeParameter('resource', 0)
		let waitMs = this.getNodeParameter('waitMs', 0)
		let id = this.getNodeParameter('workflowId', 0)

		if (typeof path !== 'string' || !path.trim()) {
			throw new TypeError('Specify a coordination node path')
		}

		if (typeof key !== 'string' || !key.trim()) {
			throw new TypeError('Specify a resource key')
		}

		if (resource !== 'mutex' && resource !== 'semaphore') {
			throw new TypeError('Select a mutex or semaphore')
		}

		if (
			typeof waitMs !== 'number' ||
			!Number.isInteger(waitMs) ||
			waitMs < 0 ||
			waitMs > 300000
		) {
			throw new RangeError('Maximum wait must be between 0 and 300000 ms')
		}

		let workflowId = this.getWorkflow().id

		if (typeof id !== 'string' || !id.trim() || id === workflowId) {
			throw new TypeError('Specify a different workflow ID')
		}

		if (items.some((_, index) => index > 0 && this.getNodeParameter('key', index) !== key)) {
			throw new Error('Group items by key before using YDB Coordination')
		}

		using startup = linkOperation(this)
		using driver = await connect(this, startup.signal)

		// Aborting the session transport would leave a queued request alive until session expiry.
		using session = new CoordinationSession(driver, { path })
		using operation = linkSignals(session.signal, this.getExecutionCancelSignal())

		try {
			await session.waitReady(startup.signal)

			let lease = await acquire(session, key, resource === 'mutex', waitMs, operation.signal)
			operation.signal.throwIfAborted()

			if (!lease) {
				return [[], items.map((item, index) => ({ ...item, pairedItem: { item: index } }))]
			}

			try {
				let child = await abortable(
					session.signal,
					this.executeWorkflow({ id }, items, undefined, {
						doNotWaitToFinish: false,
						executionMode: this.getMode(),
						...(workflowId && {
							parentExecution: {
								workflowId,
								executionId: this.getExecutionId(),
								shouldResume: false,
							},
						}),
					})
				)

				operation.signal.throwIfAborted()

				if (child.waitTill) {
					throw new Error(
						'The sub-workflow suspended. Its continuation cannot retain the YDB lease.'
					)
				}

				// A child can reorder, combine or split the inputs. Pair the run with its batch once.
				let outputs = child.data.map((branch) => branch?.map((item) => item.json) ?? [])
				let pairedItem = items.map((_, item) => ({ item }))

				return [[{ json: { executionId: child.executionId, outputs }, pairedItem }], []]
			} finally {
				if (!session.signal.aborted) {
					await lease.release(AbortSignal.timeout(5_000))
				}
			}
		} finally {
			await session.close(AbortSignal.timeout(5_000))
		}
	}
}
