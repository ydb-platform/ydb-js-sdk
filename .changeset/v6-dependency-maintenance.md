---
'@ydbjs/api': patch
'@ydbjs/auth': patch
'@ydbjs/coordination': patch
'@ydbjs/core': patch
'@ydbjs/debug': patch
'@ydbjs/error': patch
'@ydbjs/langchain': patch
'@ydbjs/query': patch
'@ydbjs/retry': patch
'@ydbjs/telemetry': patch
'@ydbjs/topic': patch
'@ydbjs/value': patch
---

Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.
