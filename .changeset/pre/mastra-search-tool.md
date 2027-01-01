---
'@ydbjs/mastra': minor
---

Expose YDB document and collection searches to Mastra agents with `createYDBSearchTool`.
The application controls the search mode, data scope, result limit and which metadata reaches the model.
Reject invalid projections without sending rejected values or projection errors to the model.
