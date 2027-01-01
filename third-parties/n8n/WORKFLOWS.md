# Build a support assistant with YDB

Use an isolated database and assign credentials after importing each workflow.
Use schema and write access for setup. Give the agent read access to manuals and stock, and a separate credential for chat history.
The examples use a synthetic product, Studio headphones with ID `9007199254740993`.
Model nodes can send prompts, conversation history and documents to a provider. Review the data and configure the provider or replace it with a local model before running a chat.

## Answer questions and check live stock

1. Run [Find a passage](workflows/search-manuals.json) once to create the knowledge base. Check that the middle passage describes pairing.
2. Run the manual branch of [Product stock lookup](workflows/database-catalog.json) to create the catalog. Check that the result contains seven units.
3. Import [Support agent](workflows/template-support.json). Connect the YDB credentials and chat model, save the workflow and open chat.
4. Ask “How do I pair the Studio headphones?” Inspect the manuals tool call. The passage says to hold the power button for five seconds. The source is in the metadata.
5. Ask “How many are in stock?” in the same session. Check the stock tool input. The product ID must remain a string.
6. Set the stock to three in the catalog workflow and run its manual branch again. Repeat the question. The agent should request current stock and report three.

The manual search uses BM25 and needs no embedding service.
The stock tool binds the product ID to fixed YQL. The model cannot select a table or supply a query.
If the model does not call the expected tool, check its instructions and the tool description in the execution log.
For a direct retrieval chain, use [Answer from manuals](workflows/search-qa.json).

## Compare four search modes

Run [Compare exact terms and vector matches](workflows/template-ranking.json) once on a YDB deployment with full-text relevance indexes, vector indexes and `HybridRank`.
The workflow creates `n8n_rank_demo`, loads three passages with fixed two-dimensional vectors and queries the table along four branches.
No external model is involved.

| Branch         | Expected first ID | Why                                                          |
| -------------- | ----------------- | ------------------------------------------------------------ |
| Full text      | 1                 | Only this passage contains the product code T2               |
| Exact vectors  | 2                 | The prepared vector matches the Bluetooth passage            |
| Vector index   | 2                 | The nearest vector is in the candidate set for the sample    |
| Hybrid ranking | 1                 | The text match receives twice the weight of the vector match |

Inspect the results in each branch. The example illustrates ranking on a tiny dataset and does not measure recall.
For more comparisons, execute the search nodes with the existing indexes. Do not rerun table creation.
With real data, compute the query vector from the text with the ingestion model.

## Remember a fact across sessions

Run [Remember preferences](workflows/template-facts.json) with the sample identity.
The manual branch records an explicitly selected language and reads it back.
Use **Read active preferences** with the same account in another workflow to retrieve the preference outside the chat window.
Change the account to verify that the lookup finds no rows.
Run [Forget a preference](workflows/template-forget.json), then repeat just the original lookup.
Only write user-approved facts. Derive tenant and account from the authenticated caller.
The query excludes expired preferences immediately and YDB TTL removes them later.

## Keep data fresh and limit repeated work

- [Handle updates and deletes from a changefeed](CDC.md). Replay a stale event after deletion and check that the document stays deleted.
- [Check cache isolation and freshness](CACHE.md). Compare embedding and answer hits when the tenant, model or knowledge revision changes.
- [Publish and inspect a job](TOPIC.md). Preview an uncommitted item before running the active consumer.
- [Limit concurrent imports](COORDINATION.md). Run two callers under the same mutex and inspect the Busy output.

Disable the workflows before cleanup. Remove only the sample tables you created.
The assistant uses `n8n_manuals`, `n8n_sample_products` and `n8n_support_demo`. The ranking and preference examples use `n8n_rank_demo` and `n8n_example_preferences`.
