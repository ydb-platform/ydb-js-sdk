# @ydbjs/auth-yandex-cloud

## 0.3.0-alpha.1

### Patch Changes

- [#755](https://github.com/ydb-platform/ydb-js-sdk/pull/755) [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for credentials, diagnostics, Topic and Coordination lifetimes. Document session cancellation and explicit setup without promising unsupported behavior.
- Updated dependencies [[`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997)]:
  - @ydbjs/auth@7.0.0-alpha.1
  - @ydbjs/debug@7.0.0-alpha.1

## 0.3.0-alpha.0

### Minor Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Keep shared token refreshes independent of individual callers. Static, metadata, and Yandex Cloud providers own a five-second foreground request budget, including retries; static and Yandex Cloud background refreshes have a thirty-second budget. Cancelling a token request stops only that caller's wait. Cached reads and callers joining a refresh do not create provider timeouts.
- Updated dependencies [[`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/abortable@7.0.0-alpha.0
  - @ydbjs/auth@7.0.0-alpha.0
  - @ydbjs/retry@7.0.0-alpha.0
  - @ydbjs/debug@7.0.0-alpha.0

## 0.2.1

### Patch Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`c8c8df1`](https://github.com/ydb-platform/ydb-js-sdk/commit/c8c8df1c8b8f3b09f46340a06c6619568e8176d4) Thanks [@polRk](https://github.com/polRk)! - Give shared IAM token exchanges their own deadline so callers can cancel their waits independently.
- Updated dependencies [[`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b), [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`ee24d08`](https://github.com/ydb-platform/ydb-js-sdk/commit/ee24d08c72e8ea928684644c1dbfeabc9f858cf2), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef), [`59b5488`](https://github.com/ydb-platform/ydb-js-sdk/commit/59b5488e8ef7735af45a61b3ceeec8ccf371d82e), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7)]:
  - @ydbjs/abortable@6.2.0
  - @ydbjs/auth@6.3.2
  - @ydbjs/debug@6.0.6
  - @ydbjs/retry@6.3.1

## 0.2.0

### Minor Changes

- [#599](https://github.com/ydb-platform/ydb-js-sdk/pull/599) [`c388ccc`](https://github.com/ydb-platform/ydb-js-sdk/commit/c388cccef45a6f5c6ba325df7f80d9b8337b156b) Thanks [@polRk](https://github.com/polRk)! - Participate in the `node:diagnostics_channel` surface defined by `@ydbjs/auth`.

  `ServiceAccountCredentialsProvider` now publishes:
  - `tracing:ydb:auth.token.fetch` — span around `getToken()` with `provider: 'yc-service-account'`.
  - `ydb:auth.token.refreshed` — `{ provider, expiresAt }` after a successful IAM token exchange.
  - `ydb:auth.token.expired` — `{ provider, stalenessMs }`, once per incident.
  - `ydb:auth.provider.failed` — `{ provider, error }` when all retries are exhausted.

  Retry attempts inside the IAM exchange are visible on `tracing:ydb:retry.*` from `@ydbjs/retry`. See `@ydbjs/auth` README for the full channel contract and the warning about safe subscribers.

### Patch Changes

- Updated dependencies [[`c388ccc`](https://github.com/ydb-platform/ydb-js-sdk/commit/c388cccef45a6f5c6ba325df7f80d9b8337b156b), [`fa32650`](https://github.com/ydb-platform/ydb-js-sdk/commit/fa32650b5393052e5802126f114355b9d3720448), [`b8b5ef5`](https://github.com/ydb-platform/ydb-js-sdk/commit/b8b5ef56b600cec4261680a5b211f4c2dd81259f), [`17d1020`](https://github.com/ydb-platform/ydb-js-sdk/commit/17d10200b0dbd1dd0d48041bf377f91dc1a15d75)]:
  - @ydbjs/auth@6.3.0
  - @ydbjs/retry@6.3.0

## 0.1.2

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only
- Updated dependencies
  - @ydbjs/auth@6.0.5
  - @ydbjs/debug@6.0.5
  - @ydbjs/retry@6.0.5

## 0.1.1

### Patch Changes

- a48d01c: Fix Service Account provider: clean private key in constructor
  - Move private key cleaning from JWT creation to constructor for better performance
  - Remove unnecessary log about warning line detection
  - Add key ID to debug logs for better traceability
  - Directly modify key.private_key instead of creating new object

## 0.1.0

### Minor Changes

- 701816e: Add Yandex Cloud Service Account authentication provider
  - New package `@ydbjs/auth-yandex-cloud` for authenticating with Yandex Cloud Service Account authorized keys
  - Supports JWT creation with PS256 algorithm
  - Automatic IAM token management with caching and background refresh
  - Built-in retry logic with exponential backoff for IAM API calls
  - Multiple initialization methods: from file, environment variable, or JSON object
