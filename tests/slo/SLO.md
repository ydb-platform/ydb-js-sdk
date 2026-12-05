# Local SLO workloads

## KV workload

KV setup, workers and teardown use one table per supervisor. If you run the phases as separate processes, set the same `SLO_KV_NAMESPACE` for those processes and a different value for each concurrent run. Setup recreates `test_<namespace>`; teardown drops it.

Set the read keyspace within the prefilled range. A successful read must return the requested row. The writer issues one UPSERT per logical write and counts success when the SDK confirms the commit. During the load window, errors and timeouts contribute to the SLO metrics. On shutdown, workers wait for in-flight requests on their original deadlines; a missing final reply or expiry of the shutdown budget leaves the run incomplete.

## Topic workload

Run against a disposable single-database YDB instance. The workload creates a unique topic for each run. Teardown drops it after successful reconciliation.

From the repository root:

```sh
npm ci
npm run build
cd tests/slo
docker compose up -d
export YDB_CONNECTION_STRING=grpc://localhost:2136/local
export WORKLOAD_REF=local-v6
npm run build
WORKLOAD_DURATION=30 npm run start:topic
```

## Topic integrity profile

`topic.setup` creates a fresh topic. The supervisor then starts `topic.write` and `topic.read` worker threads with the same run identity and settings. Each owns its driver, clients and telemetry provider. The workload duration starts after setup succeeds. `topic.teardown` removes the topic after successful delivery reconciliation; failed runs retain their topic until the test cluster is removed.

Each message has an application sequence number independent of the SDK's `seqNo`, a run fingerprint, partition identity and deterministic payload. The verifier checks the message length and identity header; payload-body integrity is covered by SDK unit and integration tests. A repeat of the same business ID at the same partition offset is allowed redelivery; a different offset for that ID is duplicate publication and fails the run.

The four progress counters are distinct:

- **Accepted:** `writer.write()` returned successfully.
- **Acknowledged:** `flush()` returned the expected sequence number for that producer’s accepted writes.
- **Delivered:** the reader returned the message and its payload passed validation.
- **Committed:** commit completed, or a later server-confirmed watermark covers an already observed message.

Expected partition-revocation errors are handled through redelivery and server-confirmed offsets. An aggregate is considered a revocation only when every nested error is a known revocation error. Other reader errors terminate the run.

In the ordinary paced workload, writers send one final boundary through the supervisor after flushing. Readers and writers exchange payloads through YDB. Writers publish the accepted and acknowledged `sdk_topic_messages` gauges; the reader publishes delivered, committed and duplicate counts.

After the duration expires, the supervisor stops the writer first. The writer finishes its final flush and closes its clients, then the supervisor sends its final checkpoints to the reader. The reader drains that tail, confirms commits and closes its own clients. Both workers must return successful results and exit cleanly. Every producer must have nonzero traffic and matching accepted/acknowledged/delivered/committed counts. A transient disconnect can recover during the run. An unexpected worker exit, a missing final result or an unconfirmed tail at the drain deadline makes reconciliation incomplete. A wrong payload or a confirmed sequence mismatch fails the integrity check. A worker restart cannot clear an earlier failure because this profile does not restart workers.

An acknowledged but undelivered tail is a failed delivery reconciliation; it does not by itself prove loss in server storage. Accepted messages with neither an ACK nor an observation remain uncertain. Both outcomes are failures.

| Parameter                      | Default    | Meaning                                                                      |
| ------------------------------ | ---------- | ---------------------------------------------------------------------------- |
| `WORKLOAD_DURATION`            | 60 seconds | Time until the supervisor requests producer stop; `0` runs until interrupted |
| `--topic.setup.partitions`     | 10         | Fixed partition count and number of producers                                |
| `--topic.write.rps`            | 100        | Total message generation rate                                                |
| `--topic.write.size`           | 1024       | Payload bytes, minimum 64                                                    |
| `--topic.write.codec`          | mixed      | `raw`, `gzip`, `zstd`, or the available codecs distributed across producers  |
| `--topic.setup.topic`          | slo-topic  | Prefix for the unique topic name                                             |
| `--topic.write.drainTimeoutMs` | 120000     | Deadline for final flush, read and commit reconciliation                     |
| `--topic.setup.phaseTimeoutMs` | 60000      | Deadline for each setup or teardown worker                                   |
| `TOPIC_RESULT_FILE`            | unset      | Optional path for the JSON result inside the workload container              |

The mixed profile assigns RAW, GZIP and, when supported by the runtime, ZSTD to consecutive partitions.

The supervisor bounds the final writer and reader drain by the configured deadline. SIGINT/SIGTERM marks an interrupted topic run as failed while allowing bounded cleanup.

For manual cleanup, pass the exact topic from the result to `node ./dist/index.js --teardown=topic.teardown --topic.teardown.topic=<name>`.

## Pull request runs

The `SLO` label runs the Topic workload on Node and Bun in a single datacenter. Both revisions compile the same workload source with their own SDK. Each run creates a separate topic and labels its metrics with `WORKLOAD_REF`. A failed workload fails the CI job. The 900-second workload allows 12 seconds per setup or teardown phase and 25 seconds for the final drain within the action’s 60-second allowance.
