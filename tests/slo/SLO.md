# Running SLO / chaos tests locally

The whole SLO stack — a multi-node YDB cluster, the chaos monkey, Prometheus/Grafana —
comes from [`ydb-slo-action`](https://github.com/ydb-platform/ydb-slo-action) and is pulled
into `compose.yaml` via a remote `include:`. `compose.override.yaml` builds the workload
image from this checkout. Nothing extra to clone: `docker compose` fetches the upstream
stack on first run.

Local Compose runs the regular topology. Add the `SLO` label to a pull request to run the [CI matrix](../../.github/workflows/slo.yml) on Node.js and Bun in both regular and 2DC (bridge) topologies.
Each job runs the same workload against the PR and base SDKs. The 2DC results have a `-2dc` suffix.

## Prerequisites

- Use Node.js 24 or newer when running the workload directly with Node.js. The supervisor uses `DisposableStack`.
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

Setup fills IDs from zero up to `--kv.setup.prefill` (exclusive) in sequential batches of up to 1000 rows. The default 1000 rows fit in one request.

Set the read keyspace within the prefilled range. A successful read must return the requested row. The writer issues one UPSERT per logical write and counts success when the SDK confirms the commit. During the load window, errors and timeouts contribute to the SLO metrics. On shutdown, workers wait for in-flight requests on their original deadlines; a missing final reply or expiry of the shutdown budget leaves the run incomplete.

## Run the topic workload under chaos

`start:topic` distributes 100 messages per second across ten producers, one per partition. A write measures one message through `flush()`. A read measures processing and committing a non-empty batch. The reader counts each producer sequence once. A gap such as 1, 2, 4 fails the run.

The writer and reader stop independently. A reader can finish behind the writer. The SLO report shows `topic_read_lag_messages` over time and `topic_final_read_lag_messages` at shutdown. Lag is the number of acknowledged messages minus unique deliveries, floored at zero because the workers export independently. It does not measure committed offsets.

After both workers stop, teardown compares the reader’s committed positions with `DescribeConsumer`. Each partition is checked against the offset following the last message it committed. An unread tail adds to lag and requires no further commits. A missing confirmation within the teardown deadline fails verification.

At 100 messages/s the report warns above 100 messages and marks values above 500 as critical. The range check uses the report's trimmed mean. The final check uses the last sample. These thresholds do not change the workload exit code.

```bash
cd tests/slo

WORKLOAD_DURATION=600 \
WORKLOAD_CURRENT_COMMAND="--setup=topic.setup --topic.setup.partitions=10 --worker=topic.write --topic.write.rps=100 --topic.write.partitions=10 --worker=topic.read --teardown=topic.teardown" \
docker compose --profile chaos --profile workload-current up --build -d

docker compose logs -f workload-current &   # follow the run (optional)
docker wait ydb-workload-current             # blocks, prints the exit code
```

Run against a disposable single-database YDB instance. Each run creates a topic with a unique suffix. Teardown drops the topic after verification succeeds. A failed verification leaves the topic available for inspection.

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
WORKLOAD_CURRENT_COMMAND="--setup=topic.setup --topic.setup.partitions=10 --worker=topic.write --topic.write.rps=100 --topic.write.partitions=10 --worker=topic.read --teardown=topic.teardown" \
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
