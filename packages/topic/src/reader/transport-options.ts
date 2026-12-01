import type { Driver } from '@ydbjs/core'

export function maxSendBytes(driver: Driver): number {
	return driver.options?.transportOptions?.maxSendBytes ?? Infinity
}
