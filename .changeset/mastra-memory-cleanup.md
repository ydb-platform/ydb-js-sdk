---
'@ydbjs/mastra': patch
---

Remove message and thread vectors from Mastra Memory in independently committed pages, including when a message spans many chunks. Memory cleanup works without configuring `maxGroupRows`. Application filter deletes and source replacements retain their atomic row budget.
