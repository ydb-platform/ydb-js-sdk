# Test embedding and answer reuse

Import [Embedding and semantic cache checks in YDB](workflows/template-cache.json).
Select the same isolated YDB database for all six YDB Database nodes, with permission to create tables, read and write.
Run the manual trigger. No model or API key is required.
The workflow writes synthetic two-dimensional vectors and answers to `n8n_sample_embeddings` and `n8n_sample_answers`.
Run it again to refresh the sample timestamps.

## Read the results

The final node runs one parameterized lookup per request.
All ten rows should have `checkPassed = true`. Seven should have `embeddingHit = true`, and exactly two should have a non-null `cachedAnswer`.

| Request                            | Embedding hit | Answer hit | Reason                                                                                      |
| ---------------------------------- | ------------- | ---------- | ------------------------------------------------------------------------------------------- |
| Same question or paraphrase        | Yes           | Yes        | The exact text has a stored vector and the nearest answer exceeds the similarity threshold. |
| Other scope                        | Yes           | No         | The finance group has its own vector. Only the support group can reuse the answer.          |
| Other prompt or knowledge revision | Yes           | No         | Changing instructions or documents invalidates the answer.                                  |
| Other model or preprocessing       | No            | No         | The stored vector belongs to a different embedding configuration.                           |
| Expired embedding                  | No            | No         | The exact vector lookup checks expiration before searching for answers.                     |
| Expired answer                     | Yes           | No         | Even a perfect vector match must pass the freshness check.                                  |
| Unrelated question                 | Yes           | No         | The vector is too far from any valid answer.                                                |

The semantic lookup uses exact cosine similarity inside the authorized scope and revisions.
To see a false hit, temporarily lower the threshold from `0.97` to `-1` in the last query.
The unrelated question will now match a cached answer and its check will fail.
Restore the threshold after the experiment.

## Adapt the workflow

Use an authenticated access scope that includes all permissions relevant to the response.
Take model, preprocessing, prompt and knowledge revisions from the application.
Change the simulated lookups to use real requests and keep the sample assertions in a separate test workflow.
On an embedding miss, calculate the vector and store it with its scope, revisions and expiration.
On an answer miss, generate the answer from current sources and store only responses that are safe to reuse within the scope.
Bypass answer reuse for stock, prices and other live data.
Measure the saved calls, latency and false hits on reviewed questions before choosing a threshold.

The example excludes expired records on every read. Configure TTL for physical cleanup of long-lived caches.
To remove the sample data, drop the two example tables in your test database.
