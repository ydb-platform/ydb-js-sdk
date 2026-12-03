---
'@ydbjs/api': patch
'@ydbjs/auth': patch
'@ydbjs/coordination': patch
'@ydbjs/core': patch
'@ydbjs/error': patch
'@ydbjs/query': patch
'@ydbjs/telemetry': patch
'@ydbjs/topic': patch
'@ydbjs/value': patch
---

Allow protobuf 2.x from 2.16.0 so applications can share the same runtime with the SDK. The workspace lockfile uses protobuf 2.17.0. Update telemetry to OpenTelemetry instrumentation 0.302.x and semantic conventions 1.45.x, compatible with the OpenTelemetry 3.x SDK.
