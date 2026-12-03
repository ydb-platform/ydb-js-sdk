---
'@ydbjs/langchain': patch
---

Preserve quoted JSONPath components in metadata filters and require boolean values for deleteAll and dropExistingTable before issuing database operations. Concurrent close calls now wait for the same cleanup result.
