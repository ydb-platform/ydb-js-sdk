import { Syntax as WireSyntax } from './gen/protos/ydb_query_pb.js'

// Keep the generated descriptor intact for decoding older messages.
export enum Syntax {
	UNSPECIFIED = WireSyntax.UNSPECIFIED,
	YQL_V1 = WireSyntax.YQL_V1,
}

export * from './gen/protos/ydb_query_stats_pb.ts'
export * from './gen/protos/ydb_query_pb.js'
export * from './gen/ydb_query_v1_grpc_pb.js'
