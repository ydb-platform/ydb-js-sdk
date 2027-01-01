# @ydbjs/mastra

## 0.1.0-alpha.1

### Minor Changes

- [#885](https://github.com/ydb-platform/ydb-js-sdk/pull/885) [`95d0210`](https://github.com/ydb-platform/ydb-js-sdk/commit/95d0210d598f4e276e8efb6c52de89e11fe00640) Thanks [@polRk](https://github.com/polRk)! - Expose YDB document and collection searches to Mastra agents with `createYDBSearchTool`.
  The application controls the search mode, data scope, result limit and which metadata reaches the model.
  Reject invalid projections without sending rejected values or projection errors to the model.

- [#886](https://github.com/ydb-platform/ydb-js-sdk/pull/886) [`1f7f9ab`](https://github.com/ydb-platform/ydb-js-sdk/commit/1f7f9abc5b4affb3617487bd50ade50143d49b76) Thanks [@polRk](https://github.com/polRk)! - Pass a connection string or an existing Driver, QueryClient or SQL tag. Use await using to drain store operations and release only resources created by YDBVector.
  Register YDBVector as a Mastra vector store with durable index definitions, exact dense retrieval, metadata filters, ID updates and bounded group writes.
  Use YDB for Mastra SemanticRecall and Workspace vector search over application-managed files. Replace each complete file with `deleteFilter` and remove deleted paths explicitly. Apply thread, resource and skill scope filters to JSON metadata before selecting the nearest rows. Declare `metadataFields` only for keys that need dedicated columns.
  Reject updates and deletions by ID if a managed table has a different primary key.

### Patch Changes

- [#913](https://github.com/ydb-platform/ydb-js-sdk/pull/913) [`b8f492d`](https://github.com/ydb-platform/ydb-js-sdk/commit/b8f492da2bdb2b6028f2b0697c91864fa0ec2ab4) Thanks [@polRk](https://github.com/polRk)! - Remove message and thread vectors from Mastra Memory in independently committed pages, including when a message spans many chunks. Memory cleanup works without configuring `maxGroupRows`. Application filter deletes and source replacements retain their atomic row budget.

- [#962](https://github.com/ydb-platform/ydb-js-sdk/pull/962) [`d1865fd`](https://github.com/ydb-platform/ydb-js-sdk/commit/d1865fd8d96df692bf370329d9d96101e2a4d88f) Thanks [@polRk](https://github.com/polRk)! - Reuse validated index layouts across YDBVector queries. Reopen the store after external schema changes. The new `inspectTable` helper in `@ydbjs/search/interop` lets adapters read table attributes and validate a collection with one DescribeTable request.
- Updated dependencies [[`d1865fd`](https://github.com/ydb-platform/ydb-js-sdk/commit/d1865fd8d96df692bf370329d9d96101e2a4d88f), [`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93), [`34dcb87`](https://github.com/ydb-platform/ydb-js-sdk/commit/34dcb87b27f33a2113ac73fbfda296e90e426d23), [`d3d6d21`](https://github.com/ydb-platform/ydb-js-sdk/commit/d3d6d2133fdf1972726da76e8044d9aee99b8490), [`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93), [`7b702ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/7b702ba0db05601650fb7174a29441ebda8fd0ef), [`698baae`](https://github.com/ydb-platform/ydb-js-sdk/commit/698baae6a7ce395c57a7d4c89d2d0959815f350b), [`92f08d6`](https://github.com/ydb-platform/ydb-js-sdk/commit/92f08d6e838b4fab2259a3d1acdd9c406f1bb5a5), [`7c2fc0b`](https://github.com/ydb-platform/ydb-js-sdk/commit/7c2fc0b0cc067f5baa910aa935a76ed90fa5db9f), [`2555f8a`](https://github.com/ydb-platform/ydb-js-sdk/commit/2555f8ae8126cbb1adf770e530b0bf6a96b801e5), [`de6cfc3`](https://github.com/ydb-platform/ydb-js-sdk/commit/de6cfc324cf867679ef6c3388eecb84c2b770acf), [`04fe484`](https://github.com/ydb-platform/ydb-js-sdk/commit/04fe4841f10f2abc851c859d0d39d0c9a8a93376), [`2b670fa`](https://github.com/ydb-platform/ydb-js-sdk/commit/2b670fae48d796a2309321197ccf2ae8c6d00809), [`d4c58aa`](https://github.com/ydb-platform/ydb-js-sdk/commit/d4c58aaff980539d765382222f5c8367490d1c41), [`e09fd3d`](https://github.com/ydb-platform/ydb-js-sdk/commit/e09fd3d41c7f8a6ff2e702cb97b126e8d5f702f5), [`c334d5b`](https://github.com/ydb-platform/ydb-js-sdk/commit/c334d5b099025e4167ac4e7301b8bd85ea433b6d), [`cf447c8`](https://github.com/ydb-platform/ydb-js-sdk/commit/cf447c8ade43bd2bef18b18ec775722c443da18b), [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997)]:
  - @ydbjs/search@7.0.0-alpha.1
  - @ydbjs/query@7.0.0-alpha.2
  - @ydbjs/api@7.0.0-alpha.2
  - @ydbjs/core@7.0.0-alpha.2
  - @ydbjs/error@7.0.0-alpha.1
