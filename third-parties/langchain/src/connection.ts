import { kRegisterLibrary } from '@ydbjs/core'
import {
	type QueryClientSource,
	QueryClientSourceError,
	acquireQueryClient,
} from '@ydbjs/query/interop'

import pkg from '../package.json' with { type: 'json' }

import { YDBVectorStoreConfigError } from './errors.js'

export function acquireClient(config: QueryClientSource) {
	let handle

	try {
		handle = acquireQueryClient(config)
	} catch (error) {
		if (error instanceof QueryClientSourceError) {
			throw new YDBVectorStoreConfigError(error.message)
		}

		throw error
	}

	// A borrowed query client can use a driver from a separate installation of core.
	handle.client.driver[kRegisterLibrary]?.(pkg.name, pkg.version)

	return handle
}
