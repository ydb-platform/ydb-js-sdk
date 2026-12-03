import type { MetadataHook } from '@ydbjs/core'
import { propagation } from '@opentelemetry/api'

import { activeTraceContext } from './context.js'

export let propagator: MetadataHook = (metadata) => {
	propagation.inject(activeTraceContext(), metadata, {
		set(carrier, key, value) {
			carrier[key] = String(value)
		},
	})
}
