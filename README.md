# YDB JavaScript SDK

[![Docs](https://ydb.js.org/)](https://ydb.js.org/) [![main coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main)

Modern, modular SDK for YDB in TypeScript/JavaScript. The `main` branch contains v7 development. For the stable SDK and its examples, see the [v6 branch](https://github.com/ydb-platform/ydb-js-sdk/tree/v6).

- Type‑safe YQL queries with tagged templates
- Automatic parameter binding and transactions
- Rich value/type system with `@ydbjs/value`
- Clear errors, retries, and diagnostics

## Other versions

- [v5](https://github.com/ydb-platform/ydb-js-sdk/tree/v5)
- [v4](https://github.com/ydb-platform/ydb-js-sdk/tree/v4.7.0)

---

## Packages

- [`@ydbjs/core`](./packages/core): Core connection and utilities
- [`@ydbjs/query`](./packages/query): YQL queries, transactions, parameters
- [`@ydbjs/coordination`](./packages/coordination): Coordination nodes and distributed semaphores
- [`@ydbjs/value`](./packages/value): YDB types and values
- [`@ydbjs/api`](./packages/api): gRPC/Protobuf service definitions
- [`@ydbjs/error`](./packages/error): YDB error handling
- [`@ydbjs/auth`](./packages/auth): Authentication (tokens, anonymous, metadata)
- [`@ydbjs/retry`](./packages/retry): Flexible retry policies

---

## Quick Start

### 1) Install

Use the `alpha` tag for v7. The `latest` tag installs v6.

```sh
npm install @ydbjs/core@alpha @ydbjs/query@alpha
```

To test a specific commit, open the **Package previews** workflow summary for that commit. Install the packages you need together, including `@ydbjs/core` and `@ydbjs/query`, using the full URLs from the summary.
The pkg.pr.new comment abbreviates the SHA. npm treats these shorter URLs as different peer dependencies even when they point to the same commit.
V7 requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`. TypeScript projects require TypeScript 7 or later.

Each push to `main` publishes its head commit with a version such as `0.0.0-main-abc1234`. When a reviewer with write access approves the current head of a PR targeting `main`, the version includes the PR number, for example `0.0.0-123-abc1234`.
If the same SHA is published again from another PR or from `main`, pkg.pr.new replaces the archive at that SHA’s URL.

### 2) Connect and Query

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

using driver = new Driver('grpc://localhost:2136/local')
await driver.ready()

await using sql = query(driver)
let resultSets = await sql`SELECT 1 + 1 AS sum`
console.log(resultSets) // [ [ { sum: 2 } ] ]
```

---

## Documentation

- [@ydbjs/core](./packages/core/README.md)
- [@ydbjs/query](./packages/query/README.md)
- [@ydbjs/coordination](./packages/coordination/README.md)
- [@ydbjs/value](./packages/value/README.md)
- [@ydbjs/api](./packages/api/README.md)
- [@ydbjs/error](./packages/error/README.md)
- [@ydbjs/auth](./packages/auth/README.md)
- [@ydbjs/retry](./packages/retry/README.md)

Project docs:

- [Releasing](./RELEASING.md)
- [Versioning](./VERSIONING.md)
- [Contributing](./CONTRIBUTING.md)

---

## Examples

### Parameterized query

```ts
import { Int64 } from '@ydbjs/value/primitive'

await sql`SELECT ${new Int64(100n)} AS value`
```

### Transactions

```ts
await sql.begin(async (tx, signal) => {
  await tx`INSERT INTO users (id, name) VALUES (1, 'Alice')`
  await tx`UPDATE users SET name = 'Bob' WHERE id = 1`
})
```

### Error handling

```ts
import { YDBError } from '@ydbjs/error'
try {
  await sql`SELECT * FROM non_existent_table`
} catch (error) {
  if (error instanceof YDBError) {
    console.error('YDB Error:', error.message)
  }

  throw error
}
```

---

## AI Assistant Configuration

For projects using YDB SDK, you can configure AI assistants (GitHub Copilot, Cursor, etc.) to generate secure YQL code.

Multiple example configuration files are provided in `packages/query/ai-instructions/`:

- `.cursorrules.example` - Cursor AI instructions
- `.instructions.example.md` - General AI assistant guidelines
- `.copilot-instructions.example.md` - GitHub Copilot specific
- `.ai-instructions.example.md` - Alternative general format

Copy the appropriate file to your project root to enable secure AI code generation that follows YDB security best practices.

---

## FAQ

- **Add a new service?** Use `@ydbjs/api` for gRPC definitions.
- **Work with YDB types?** Use `@ydbjs/value`.
- **Implement retries?** Use `@ydbjs/retry`.
- **More examples?** See package docs, [local examples](./examples), or explore [ydb-js-examples](https://github.com/ydb-platform/ydb-js-examples) repository with comprehensive real-world examples.

---

## Developer Guide

- Build: `npm run build`
- Test (all): `npm test`
- Lint: `npm run lint`
