# YDB nodes for n8n

Start with a support assistant that remembers a conversation and answers questions from product manuals.
Then let it look up live catalog data and refresh its knowledge when a product changes.
The same YDB database can hold the application records, search indexes, chat history and work queue.

The proposed `@ydbjs/n8n-nodes-ydb` community package uses the YDB JavaScript SDK v7 and ships all nodes as ESM only.
The initial target is [self-hosted n8n](https://docs.n8n.io/integrations/community-nodes/installation-and-management).
The SDK is a runtime dependency, so [n8n's verification rules](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines#no-external-dependencies) currently rule out the standard n8n Cloud distribution route.

## Delivery order

Deliver each node with its tests and example, and release independent nodes as they become ready.

| Stage | What to ship                                         | What users can do                                                        | Prerequisite                                         |
| ----- | ---------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| 1     | YDB credentials, Chat Memory, Vector Store           | Resume a chat and answer questions from uploaded manuals                 | SDK v7 and a compatible n8n runtime                  |
| 2     | YDB Search, Document Store                           | Compare search modes and replace a document without leaving old passages | A compatible table and indexes for the chosen mode   |
| 3     | YDB Database, Topic                                  | Look up stock, update a catalog and publish indexing jobs                | Shared credentials and the Query and Topic clients   |
| 4     | YDB Trigger for topics and CDC, YDB Coordination     | Process changes and limit concurrent work across workers                 | Verified workflow completion and session lifetimes   |
| 5     | Cache, long-term memory and knowledge base templates | Reuse embeddings and answers, and recall facts across sessions           | Search, conversation history and versioned documents |

The [v7 alpha release](https://github.com/ydb-platform/ydb-js-sdk/pull/893) includes `@ydbjs/search@7.0.0-alpha.1` and `@ydbjs/langchain@0.3.0-alpha.2`.
The LangChain adapter already uses Search internally. Use compatible v7 releases of `@ydbjs/core`, `@ydbjs/query` and `@ydbjs/value` from the first stage.
Once credentials work, stages 2 and 3 can proceed in parallel with Chat Memory and Vector Store.
Topic publishing can ship before the trigger, and coordination can ship independently of both.
The first release does not depend on a change to n8n.

## 1. Connect a chat agent to YDB

Build two workflows for the first release.

1. **Load manuals.** Read sample files, split them into passages and send them to YDB Vector Store with a stable ID for each passage.
2. **Answer questions.** Connect Chat Trigger to AI Agent. Attach a chat model, YDB Chat Memory to Memory and YDB Vector Store to Tool. Use the same embedding model in both workflows.

Use one credential type for all nodes, with separate saved connections for different access rights.
Support an endpoint, database path, TLS and a connection test for both a self-managed YDB cluster and Yandex Cloud.
Use the SDK providers for username and password, access token or service account key.
Keep secrets in n8n credentials and out of exported workflows, errors and logs.

**YDB Chat Memory** connects to the Memory input of an AI Agent through the [n8n AI node SDK](https://github.com/n8n-io/n8n/blob/master/packages/%40n8n/ai-node-sdk/README.md#memory-nodes).
Scope history by application, tenant and session, read a bounded window, and save a turn atomically.
Support clearing a conversation through Chat Memory Manager and setting retention with TTL.
Test a second execution, concurrent turns, two tenants with the same session ID and an expired conversation.
Exclude expired messages when reading even if physical deletion is pending.

**YDB Vector Store** uses [`YDBVectorStore`](https://github.com/ydb-platform/ydb-js-sdk/blob/main/third-parties/langchain/README.md) for the [standard n8n vector store operations](https://docs.n8n.io/integrations/builtin/cluster-nodes/root-nodes/n8n-nodes-langchain.vectorstoreqdrant).
Accept documents from a loader and splitter, connect an Embeddings node, and support upsert and delete by stable ID.
Offer Get Many, a read-only tool for AI Agent and a Vector Store output (`ai_vectorStore`) for existing chains.
Start with exact search and offer an explicit vector index build after the initial load for approximate search.

Test replacing Qdrant or Pinecone in an existing workflow while keeping the model, prompt, retriever limit and optional reranker.
Load the documents into YDB first and reconnect the storage node.
Verify the built-in Vector Store Retriever with and without a reranker on each supported n8n version before advertising compatibility.
[n8n #49082](https://github.com/n8n-io/n8n/pull/49082) addresses a class identity check that can reject ESM stores.
The direct AI Agent tool and the YDB Search retriever below bypass that check.

## 2. Search manuals and business tables

**YDB Search** has two independent settings.
The operation sets how n8n consumes the result.
The search mode sets how YDB ranks the matches.

| Operation            | Connection     | Example                                                 |
| -------------------- | -------------- | ------------------------------------------------------- |
| Get Many             | `main`         | Return ranked items to the next workflow step           |
| As Retriever         | `ai_retriever` | Connect directly to Question and Answer Chain           |
| As Tool for AI Agent | `ai_tool`      | Let the agent ask a question against a fixed collection |

| Search mode                                          | Input                                | Required YDB index                                        |
| ---------------------------------------------------- | ------------------------------------ | --------------------------------------------------------- |
| Full-text (BM25)                                     | Text only, hide the Embeddings input | Full-text relevance                                       |
| Exact vector (KNN)                                   | Query embedding                      | None                                                      |
| Approximate vector (ANN)                             | Query embedding                      | Vector                                                    |
| [Hybrid](https://ydb.tech/docs/en/dev/hybrid-search) | Original text and query embedding    | Both indexes on the same table, with `HybridRank` enabled |

For vector queries, use the same model and dimensions as ingestion.
Allow a prepared vector for Get Many on a mapped table.
Expose hybrid weights where supported and preserve rank order without inventing a numeric score.
Let the workflow author set the table, visible fields, access scope and maximum result count.
The agent supplies only the search text.
Use separate collections if the chosen mode cannot enforce tenant isolation on the server.
Reject unsupported filters before calling the embedding model and never silently switch search modes.

Choose the storage layout once for ingestion and retrieval.

- Use [`SearchCollection`](https://github.com/ydb-platform/ydb-js-sdk/blob/main/packages/search/README.md#open-a-collection) for existing business tables, typed filters, field projections and prepared vectors.
- Use **YDB Document Store** for versioned documents. The SDK stores passages by `(documentId, chunkIndex)`. Add or replace text or ordered chunks by ID, read a document and delete it. Compute embeddings before the transaction and reject stale edits. Replacing five chunks with three must remove the two obsolete chunks in the same transaction.
- Use [`YDBRetriever`](https://github.com/ydb-platform/ydb-js-sdk/blob/main/third-parties/langchain/README.md#read-an-existing-table) to search the Vector Store table from stage 1 in all four modes. The adapter supports metadata filters for KNN and BM25 only.

Validate keys, columns, vector dimensions and indexes before reuse. Do not silently migrate tables.
For [neighboring passages](https://github.com/ydb-platform/ydb-js-sdk/blob/main/packages/search/README.md#read-context-around-a-search-hit), call `DocumentStore.getChunks` with `version: hit.version` and repeat the search on a version conflict.
Verify that `DocumentStore.search` rejects missing or unready indexes before requesting an embedding for ANN or hybrid search.
Test a server with `HybridRank` disabled separately. Index readiness alone cannot establish support for hybrid queries.

## 3. Work with application data and publish jobs

**YDB Database** offers parameterized YQL, List Tables, Describe Table, a visual Select, Insert, Update, Upsert, Delete and Bulk Upsert.
Map n8n fields to the table schema, preserve 64-bit IDs as strings and distinguish an omitted field from an explicit null.
Bound batches and result sizes, preserve input item links and report which batches were acknowledged.
Give agents a predefined query with typed parameters, such as a stock lookup by product ID.

**YDB Topic** publishes single messages or batches with metadata through the [Topic client](../packages/topic/README.md).
Route related jobs by message group or select a specific partition.
Wait for acknowledgement before reporting success and preserve an unknown outcome on a lost reply.
Use stable job IDs so consumers can recognize retries.
When every committed row change must create work, use CDC instead of relying on two separate workflow steps to commit together.

## 4. React to events and coordinate workers

**YDB Trigger** reads a topic or an existing [CDC changefeed](https://ydb.tech/docs/en/concepts/cdc) on a row table.
Expose topic, partition, offset and payload, plus the key and operation for CDC.
Limit concurrent runs and commit offsets only after the workflow succeeds.
Within each partition, never advance past an unfinished or failed message.
Test failure, cancellation, restart, reassignment and replay after a side effect succeeds but the commit is lost.
Require idempotent downstream effects.
Disable this delivery mode where n8n cannot report completion, including [Engine v2 in n8n 2.50.23](https://github.com/n8n-io/n8n/blob/n8n%402.50.23/packages/cli/src/workflows/triggers/engine-v2-active-triggers.ts#L47-L71).

For the CDC tutorial, watch the source manuals table and write passages to a separate table.
Track an ordered source revision per document, including a deletion marker.
Check the revision atomically with the target write or deletion before shipping this template.
The document content hash alone cannot order events.
Pause an embedding job, delete its source and verify that the late result cannot restore the document.

**YDB Coordination** runs a short sub-workflow under a [mutex or semaphore](../packages/coordination/README.md).
Use a mutex to serialize imports for one catalog or a semaphore to limit simultaneous model calls across workers.
Offer a bounded wait or a Busy output and release the lease when the call ends.
Keep the session within one execution and exclude children that can [suspend and resume](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait).
Test two workers competing for the same key and the loss of a session during a write.
A child can outlive a lost lease.
For strict write ordering, the destination must reject writes from stale owners even when each operation is idempotent.
Evaluate leader election and watching semaphore changes separately for long-running tasks.

## 5. Turn repeated workflows into reusable templates

Start with templates and promote a pattern to a dedicated node only when users repeatedly need the same logic.

- **Embeddings Cache** reuses vectors by content, preprocessing settings and model revision.
- **Semantic Cache** reuses an answer within an access scope, prompt revision, knowledge version and TTL. Measure false hits alongside saved model calls. Exclude live stock and price queries.
- **Long-Term Memory** retrieves selected facts across sessions with explicit retention and deletion controls.
- **Knowledge Base** combines loading, splitting, versioned replacement, search and source citations.

## Tutorials and workflow templates

Publish each tutorial with an importable workflow, a small synthetic dataset, setup and cleanup steps, expected output and a short video.
Use the same catalog and manuals throughout the series so readers can extend a working example.
Keep the tested workflow JSON with its example in the SDK repository.
Link it from the YDB tutorial and submit the workflow to the n8n template gallery if it meets the submission rules.

| Stage | Tutorial                                            | What the reader can verify                                                            |
| ----- | --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1     | Build a support bot that remembers a conversation   | Ask a follow-up after restarting n8n, then start a separate chat                      |
| 1     | Answer questions from manuals with YDB Vector Store | Load a manual twice with stable IDs and return a passage with its source              |
| 2     | When vector search misses a product code            | Compare BM25, KNN, ANN and hybrid results for an exact code and a paraphrase          |
| 3     | Give an agent a live product catalog                | Combine a manual citation with a typed stock lookup, then change the stock            |
| 4     | Keep a knowledge base current with CDC              | Edit, shorten and delete a manual, then check which passages remain searchable        |
| 4     | Build a document queue that survives a restart      | Stop a worker before offset commit and verify that replay leaves one document version |
| 4     | Share a concurrency limit across n8n workers        | Measure peak simultaneous model calls and observe the Busy output                     |
| 5     | Reduce repeated model calls                         | Compare model calls, latency and incorrect cache hits with caching on and off         |
| 5     | Run a support assistant on one YDB database         | Combine chat history, hybrid retrieval, live records, changefeeds and bounded workers |

Before each release, install the packed module in a clean self-hosted n8n instance and import the corresponding workflows.
Record the tested Node.js, n8n, SDK and YDB versions, required server features and model settings with each example.
Run the published steps against real YDB, including the failure cases, before recording the demo.
Track template usage where available, npm downloads and reported deployments separately from tutorial views.
