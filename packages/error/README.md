# @ydbjs/error

[![error coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=error)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/packages/error)

The `@ydbjs/error` package provides utilities for handling YDB-specific errors in JavaScript/TypeScript applications. It simplifies error classification and provides detailed error messages for better debugging and troubleshooting.

## Features

- Error classification for YDB-specific error codes
- Detailed error messages with severity levels
- TypeScript support with type definitions

## Installation

Install the package using npm:

```sh
npm install @ydbjs/error@alpha
```

## Usage

`TransactionCompletionError` from `@ydbjs/error` means the database commit succeeded but a completion hook failed. Its `committed` field is `true`, and `cause` contains the original hook error. Replaying the transaction would repeat work already committed.

### Server-directed retries

The driver and static login client use `createRpcError` for gRPC service failures. After `isServiceError(error)`, a temporary YDB rejection with a valid retry hint exposes `error.issueCode`, `error.retryDelayMs` and `error.retryAt`. Compare `retryAt` with `performance.now()` in the same process. It is the earliest retry time, measured from the arrival of the status. The original code, details and metadata remain available.

### Handling YDB Errors

```ts
import { create } from '@bufbuild/protobuf'
import { YDBError } from '@ydbjs/error'
import { IssueMessageSchema, StatusIds_StatusCode } from '@ydbjs/api/operation'

try {
  throw new YDBError(StatusIds_StatusCode.ABORTED, [
    create(IssueMessageSchema, { severity: 0, issueCode: 14, message: 'Some error message' }),
  ])
} catch (error) {
  if (error instanceof YDBError) {
    console.error('YDB Error:', error.message)
    console.error('Error Code:', error.code)
  }

  throw error
}
```

## Development

### Building the Package

```sh
npm run build
```

### Running Tests

```sh
npm test
```

For watch mode during development:

```sh
npm run test:watch
```

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
