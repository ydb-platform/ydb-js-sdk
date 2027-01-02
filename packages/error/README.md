# @ydbjs/error

[![error coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=error)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/packages/error)

The `@ydbjs/error` package provides utilities for handling YDB-specific errors in JavaScript/TypeScript applications. It simplifies error classification and provides detailed error messages for better debugging and troubleshooting.

## Features

- Error classification for YDB-specific error codes
- Detailed error messages with severity levels
- TypeScript support with type definitions

## Installation

Install the package using npm:

```sh
npm install @ydbjs/error
```

## Usage

`TransactionCompletionError` from `@ydbjs/query/client` means the database commit succeeded but a completion hook failed. Its `committed` field is `true`, and `cause` contains the original hook error. Replaying the transaction would repeat work already committed.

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

## gRPC retry information

`getRpcRetryInfo(error)` returns `{ issueCode, retryDelayMs }` for a temporary gRPC rejection reported by the driver. It returns `undefined` for older servers, unknown reasons and malformed hints. The original gRPC code and details stay on the same error.

The driver uses `attachRpcRetryInfo(error, bytes)` to read the binary status trailer on a `RESOURCE_EXHAUSTED` response. It retains only the YDB issue code and delay. Applications normally only need the getter.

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
