# Topic examples for ydb.tech

This application is the source of the JavaScript and TypeScript snippets in the
topic reference on ydb.tech. It uses workspace packages from this checkout.

Start a local YDB instance and install `lzop` for the LZOP example
(`sudo apt-get install lzop` on Ubuntu). Run from the repository root with
a Node.js version supported by this workspace:

```sh
npm ci
npm run build -- --filter=@ydbjs/ydb-tech-topic...
npm start --workspace=@ydbjs/ydb-tech-topic
```

`YDB_CONNECTION_STRING` defaults to `grpc://localhost:2136/local`.
The application checks management operations, codecs, acknowledgments, metadata,
reader selectors and commit variants. It creates and removes uniquely named topics.

The multi-topic reader combines a partition list for the first topic, a maximum
lag for the second and a start timestamp for the third. The custom codec uses
gzip under codec ID 10000.
