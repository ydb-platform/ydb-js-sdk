# @ydbjs/api

The `@ydbjs/api` package provides TypeScript/JavaScript bindings for interacting with YDB services. It includes generated gRPC service definitions and protocol buffer types for various YDB APIs.

## Features

- gRPC service definitions for YDB APIs
- Protocol buffer types for YDB entities
- TypeScript support with type definitions

## Installation

Install the package using npm:

```sh
npm install @ydbjs/api
```

## Usage

### Importing Services

```ts
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { CmsServiceDefinition } from '@ydbjs/api/cms'
import { QueryServiceDefinition } from '@ydbjs/api/query'
```

### Using with @ydbjs/core

Driver takes the database from the connection string and adds database and authentication metadata to each call.

```ts
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { Driver } from '@ydbjs/core'

using driver = new Driver('grpc://localhost:2136/local')
let signal = AbortSignal.timeout(5000)
await driver.ready(signal)
let client = driver.createClient(DiscoveryServiceDefinition)

let response = await client.listEndpoints({ database: driver.database }, { signal })
console.log(response)
```

### Using the standalone transport

A standalone client connects to one authority. A `Driver` handles YDB endpoint discovery, authentication, database metadata, and node selection.

```ts
import { createClientFactory, createChannel } from 'nice-grpc'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'

let channel = createChannel('localhost:2136')
try {
  let client = createClientFactory().create(DiscoveryServiceDefinition, channel)
  let response = await client.listEndpoints({ database: '/local' })
  console.log(response)
} finally {
  channel.close()
}
```

## Development

### Generating gRPC and Protocol Buffer Files

Use Node.js 22.6 or later to regenerate the bindings from `packages/api`. Both Buf templates pin the same YDB protocol revision. The message template also pins the Google APIs revision for `RpcStatusSchema` and `RetryInfoSchema`, exported from `@ydbjs/api/operation`. The command installs the tools from `plugins/package-lock.json` before generation.

```sh
npm run generate
```

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
