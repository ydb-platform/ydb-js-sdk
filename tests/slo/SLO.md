# Running SLO / chaos tests locally

The whole SLO stack — a multi-node YDB cluster, the chaos monkey, Prometheus/Grafana —
comes from [`ydb-slo-action`](https://github.com/ydb-platform/ydb-slo-action) and is pulled
into `compose.yaml` via a remote `include:`. `compose.override.yaml` builds the workload
image from this checkout. Nothing extra to clone: `docker compose` fetches the upstream
stack on first run.

Select the same topology, runtime and workload options as the CI job when comparing results.

## Prerequisites

- Docker with Compose v2.20+ (remote git `include:` support).
- Build the workload bundle once (the image copies `dist/`, it does not build inside):

  ```bash
  npm --prefix tests/slo run build
  ```

  Re-run after changing any workload under `workloads/`.

## Profiles

The stack is split by compose profiles so you only pay for what you need:

| Profile            | Brings up                         |
| ------------------ | --------------------------------- |
| `chaos`            | chaos monkey + blackhole node     |
| `telemetry`        | Prometheus + Grafana              |
| `workload-current` | the workload container (this SDK) |
| `extra-nodes`      | database-3..5 (larger cluster)    |

The storage/database nodes come up regardless — they are the cluster under test.

> **Do not** add `--abort-on-container-exit` / `--exit-code-from`. The stack has
> one-shot init containers (`storage-init`, `database-init`, `database-readiness`)
> that exit `0` by design; either flag tears the whole cluster down the moment the
> first init finishes — before the workload ever starts. Use the detached +
> `docker wait` pattern below to capture the workload's exit code.

## Run the KV workload under chaos

```bash
cd tests/slo

WORKLOAD_DURATION=600 docker compose \
  --profile telemetry \
  --profile chaos \
  --profile workload-current \
  up --build
```

`WORKLOAD_CURRENT_COMMAND` is empty by default, so the image runs its baked KV command.
The workload reports integrity through its exit code. The SLO report shows operation errors, successful throughput and latency against the configured thresholds.

KV setup, workers and teardown use one table per supervisor. If you run the phases as separate processes, set the same `SLO_KV_NAMESPACE` for those processes and a different value for each concurrent run. Setup recreates `test_<namespace>`; teardown drops it.

Set the read keyspace within the prefilled range. A successful read must return the requested row. The writer issues one UPSERT per logical write and counts success when the SDK confirms the commit. During the load window, errors and timeouts contribute to the SLO metrics. On shutdown, workers wait for in-flight requests on their original deadlines; a missing final reply or expiry of the shutdown budget leaves the run incomplete.

## Run the topic workload under chaos

Bring up the stack in detached mode, then use `docker wait` to capture the workload’s exit code. The run verifies every accepted business sequence through the final consumer commit.

```bash
cd tests/slo

WORKLOAD_DURATION=600 \
WORKLOAD_CURRENT_COMMAND="--setup=topic.setup --topic.setup.partitions=10 --worker=topic.write --topic.write.rps=100 --worker=topic.read --teardown=topic.teardown" \
docker compose --profile chaos --profile workload-current up --build -d

docker compose logs -f workload-current &   # follow the run (optional)
docker wait ydb-workload-current             # blocks, prints the exit code
```

## Topic integrity profile

`topic.setup` creates a fresh topic. The supervisor then starts `topic.write` and `topic.read` worker threads with the same run identity and settings. Each owns its driver, clients and telemetry provider. The workload duration starts after setup succeeds. `topic.teardown` removes the topic after successful delivery reconciliation; failed runs retain their topic until the test cluster is removed.

Each message has an application sequence number independent of the SDK's `seqNo`, a run fingerprint, partition identity and deterministic payload. The verifier checks the message length and identity header; payload-body integrity is covered by SDK unit and integration tests. A repeat of the same business ID at the same partition offset is allowed redelivery; a different offset for that ID is duplicate publication and fails the run.

The four progress counters are distinct:

- **Accepted:** `writer.write()` returned successfully.
- **Acknowledged:** `flush()` returned the expected sequence number for that producer’s accepted writes.
- **Delivered:** the reader returned the message and its payload passed validation.
- **Committed:** commit completed, or a later server-confirmed watermark covers an already observed message.

After the reader closes, the workload calls `DescribeConsumer` to verify that each partition’s committed offset equals the last delivered offset plus one. It polls incomplete statistics within the existing drain deadline. A mismatch fails the run and retains the topic.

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

The `SLO` label runs the Topic workload on Node and Bun in the regular and two-datacenter topologies. Both revisions compile the same workload source with their own SDK. Each run creates a separate topic and labels its metrics with `WORKLOAD_REF`. A failed workload fails the CI job. The 900-second workload allows 12 seconds per setup or teardown phase and 25 seconds for the final drain within the action’s 60-second allowance.

Select the runtime with `IMAGE=oven/bun` to exercise the Bun build instead of Node.

## Diagnosing a run

Two opt-in knobs, both forwarded into the workload container (empty by default):

- `DEBUG='ydbjs:*'` — full `@ydbjs/debug` output (driver, grpc, retry, topic). Note the
  `ydbjs:` prefix (not `ydb:`). Narrow it (`ydbjs:topic:*`) or drop the per-message noise
  (`ydbjs:*,-ydbjs:topic:writer:event,-ydbjs:topic:reader:event`) to keep the log readable.
- `NODE_OPTIONS='--import ./instrument.js'` — attaches `instrument.ts`, a preload that
  subscribes to the writer's and reader's `diagnostics_channel` events and prints session /
  partition / reconnect / terminal-error payloads. It is loaded out-of-band (never imported
  by a worker) so the workload code stays clean, exactly like an OpenTelemetry agent. The
  preload runs in every worker thread, which is required — `diagnostics_channel` is
  thread-local, so the subscriber must live in the same thread as the writer/reader.

```bash
cd tests/slo

DEBUG='ydbjs:*,-ydbjs:topic:writer:event,-ydbjs:topic:reader:event' \
NODE_OPTIONS='--import ./instrument.js' \
WORKLOAD_DURATION=600 \
WORKLOAD_CURRENT_COMMAND="--setup=topic.setup --topic.setup.partitions=10 --worker=topic.write --topic.write.rps=100 --worker=topic.read --teardown=topic.teardown" \
docker compose --profile chaos --profile workload-current up --build -d

docker logs -f ydb-workload-current   # DEBUG + [dc] lifecycle + [safety] on crash
```

## Teardown

```bash
docker compose \
  --profile telemetry \
  --profile chaos \
  --profile workload-current \
  down -v          # -v also drops volumes for a clean cluster next run
```

## Lightweight dev stack (no chaos)

For a quick single-node YDB + Prometheus (fast startup, for `npm run start:kv` /
`start:topic` against `localhost:2136`), use the dev compose instead:

```bash
docker compose -f compose.dev.yaml up
```
