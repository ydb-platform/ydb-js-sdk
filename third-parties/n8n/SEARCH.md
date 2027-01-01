# Search and retrieval in n8n

## Find a passage without an embedding model

Import [Find a passage and its context](workflows/search-manuals.json) and select a YDB credential on each YDB node.
Use a test database where you can create tables and full-text indexes with a composite primary key.
The first run creates `n8n_manuals`, writes a three-part Studio headphones manual and finds the second passage with the keyword `pairing`.
The last node returns all three steps in order from that version.
After setup, bypass **Create manuals table** on subsequent runs.
A failed index build can leave a table in place. Check its state before retrying.

Use **YDB Document Store** when updates must replace an entire document.
Insert or replace either a single text or an ordered JSON array of chunks under a stable ID.
Shortening a document removes obsolete passages.
Pass the version from Get Document to Expected Version to reject stale writes.
Get Passage Context uses the hit's ID, `metadata.chunkIndex` and `metadata.version`. Repeat the search if the document has changed.
To use vectors, enable Use Embeddings for both table creation and writes. Keep the model ID, revision and dimensions consistent.

## Search one row per passage

Import [Search a manual with YDB and Ollama](workflows/search-vectors.json).
Select YDB credentials and connect an Ollama account with `nomic-embed-text` available.
Run the workflow to upsert `studio-pairing` in `n8n_vectors` and return that ID for the question about connecting headphones.
Use the same Embeddings connection and model revision for indexing and retrieval.

**YDB Vector Store** accepts text and JSON metadata per input item.
With Use Document Loader enabled, connect the Default Data Loader and its optional text splitter.
Each loaded passage uses the JSON encoding of `[documentId, chunkIndex]` as its row ID.
Keep the returned IDs to delete individual rows. Replacing a shorter input does not remove previously written rows at higher indices.
The SDK may commit writes in multiple batches. Use stable IDs to retry the same input.

Get Many returns one item per match, linked to the input item.
As Tool for AI Agent accepts only search text from the agent.
For clients that expect a vector store, use As Vector Store for Chain/Tool.
Some n8n versions [reject ESM stores in Vector Store Retriever](https://github.com/n8n-io/n8n/pull/49082). Connect **YDB Search → As Retriever** directly to Question and Answer Chain instead.
An optional Reranker reorders the retrieved documents.

## Choose a search mode

**YDB Search** supports Get Many, As Retriever and As Tool for AI Agent.
Select the source that wrote the table. Vector Store and Document Store have different layouts.

| Mode                     | Inputs                       | Setup                                            |
| ------------------------ | ---------------------------- | ------------------------------------------------ |
| Full-Text (BM25)         | Text                         | Full-text relevance index                        |
| Exact Vector (KNN)       | Embeddings                   | No index                                         |
| Approximate Vector (ANN) | Embeddings                   | Vector index                                     |
| Hybrid                   | Original text and Embeddings | Both indexes and server support for `HybridRank` |

Build the vector index after loading representative data.
Vector Store has separate operations to create the full-text and vector indexes. Document Store creates the full-text index with the table.
Hybrid results retain their rank order. There is no combined numeric score.

Mapped Table reads an existing row table with a single Utf8 or Uint64 key, Utf8 text, optional Json metadata mapping and a packed Float32 vector in a String column for vector modes.
Specify physical column names and the indexes on those columns. The vector metric is cosine similarity.
For Get Many, enable Use Prepared Vector to supply a JSON array instead of an embedding model. Hybrid still needs the query text.
Text Weight and Vector Weight adjust reciprocal rank fusion on mapped tables.
Vector Store and Mapped Table accept metadata path filters for BM25 and KNN, for example `{"source":"manual"}`.
Use credentials and separate tables for access isolation. Do not rely on model-generated filters.

Use the Database node to drop the two example tables when you no longer need them.
An embedding provider may finish a request after cancellation. A lost write acknowledgement leaves the result unknown.

## Connect a question and answer chain

After loading the sample manual, import [Answer from YDB manuals](workflows/search-qa.json).
Assign a credential with read access to `n8n_manuals` and configure the chat model.
The chat model receives your question and retrieved passages. Use a local model for private data.
Ask “pairing” and check that the context includes the five-second button hold.
The chain connects directly to the YDB Search Retriever output.
