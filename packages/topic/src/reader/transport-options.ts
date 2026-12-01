import type { Driver } from '@ydbjs/core'

export function maxSendBytes(driver: Driver): number {
	let limit = driver.options?.channelOptions?.['grpc.max_send_message_length']
	return limit === undefined || limit < 0 ? Infinity : limit
}
