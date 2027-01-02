import { IssueMessageSchema } from '@ydbjs/api/operation'
import type { RpcError } from '@ydbjs/grpc'

// YDB reports these reasons for transient resource exhaustion (ydb-platform/ydb#64025).
let KIKIMR_TEMPORARILY_UNAVAILABLE = 2005
let KIKIMR_OVERLOADED = 2006

export function transientIssueCode(error: RpcError): number | undefined {
	if (typeof error.unpackDetails !== 'function') {
		return undefined
	}

	for (let issue of error.unpackDetails(IssueMessageSchema)) {
		let code = issue.issueCode
		if (code === KIKIMR_TEMPORARILY_UNAVAILABLE || code === KIKIMR_OVERLOADED) {
			return code
		}
	}

	return undefined
}
