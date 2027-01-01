---
'@ydbjs/coordination': patch
---

Withdraw cancelled semaphore, mutex and election requests so they cannot silently acquire ownership later. Acknowledged acquisitions still return their lease. A new claim on the same session and name waits for any in-flight release.
