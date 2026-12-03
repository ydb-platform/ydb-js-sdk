import type { MetadataHook } from '@ydbjs/core'
import { propagation } from '@opentelemetry/api'

import { activeTraceContext } from './context.js'

/** Preserve the active baggage while propagating the SDK subscriber span, when present. */
export let propagator: MetadataHook = (metadata) => {
	propagation.inject(activeTraceContext(), metadata, {
		set(carrier, key, value) {
			carrier[key] = String(value)
		},
	})
}
