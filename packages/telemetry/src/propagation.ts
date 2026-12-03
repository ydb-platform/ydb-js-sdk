import { propagation } from '@opentelemetry/api'
import { type ClientMiddleware, Metadata } from 'nice-grpc'

import { activeTraceContext } from './context.js'

/** Preserve the active baggage while propagating the SDK subscriber span, when present. */
export let propagator: ClientMiddleware = async function* (call, options) {
	let metadata = Metadata(options.metadata)

	propagation.inject(activeTraceContext(), metadata, {
		set(carrier, key, value) {
			carrier.set(key, String(value))
		},
	})

	return yield* call.next(call.request, { ...options, metadata })
}
