---
'@ydbjs/core': patch
---

Handle failed background discovery rounds after the driver is ready. The driver continues serving the last known endpoints and refreshes them on the next successful round.

Retry empty endpoint lists within the discovery deadline. Driver readiness requires a usable endpoint, and an empty refresh preserves the last known routes.
