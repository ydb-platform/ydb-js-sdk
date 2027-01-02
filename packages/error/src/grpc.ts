import { anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema } from '@ydbjs/api/operation'
import type { RpcError } from '@ydbjs/grpc'

// YDB reports these reasons for transient resource exhaustion (ydb-platform/ydb#64025).
let KIKIMR_TEMPORARILY_UNAVAILABLE = 2005
let KIKIMR_OVERLOADED = 2006

export function transientIssueCode(error: RpcError): number | undefined {
	for (let detail of error.statusDetails ?? []) {
		try {
			let code = anyUnpack(detail, IssueMessageSchema)?.issueCode
			if (code === KIKIMR_TEMPORARILY_UNAVAILABLE || code === KIKIMR_OVERLOADED) return code
		} catch {
			// A malformed issue cannot invalidate a separate google.rpc.RetryInfo.
		}
	}
	return undefined
}
