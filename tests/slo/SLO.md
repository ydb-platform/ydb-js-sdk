# Local Topic workload

Run against a disposable single-database YDB instance. Each run creates a topic with a unique suffix. Teardown drops the topic after verification succeeds. A failed verification leaves the topic available for inspection.

Use Node.js 24 or newer for local SLO runs. From the repository root:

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

`start:topic` distributes 100 messages per second across ten producers, one per partition. A write measures one message through `flush()`. A read measures processing and committing a non-empty batch. The reader counts each producer sequence once. A gap such as 1, 2, 4 fails the run.

The writer and reader stop independently. A reader can finish behind the writer. The SLO report shows `topic_read_lag_messages` over time and `topic_final_read_lag_messages` at shutdown. Lag is the number of acknowledged messages minus unique deliveries, floored at zero because the workers export independently. It does not measure committed offsets.

After both workers stop, teardown compares the reader’s committed positions with `DescribeConsumer`. Each partition is checked against the offset following the last message it committed. An unread tail adds to lag and requires no further commits. A missing confirmation within the teardown deadline fails verification.

At 100 messages/s the report warns above 100 messages and marks values above 500 as critical. The range check uses the report's trimmed mean. The final check uses the last sample. These thresholds do not change the workload exit code.

```sh
WORKLOAD_DURATION=30 node ./dist/index.js \
  --setup=topic.setup --topic.setup.partitions=2 \
  --worker=topic.write --topic.write.rps=20 --topic.write.size=256 \
  --worker=topic.read --teardown=topic.teardown
```

For worker-local Topic session, partition and reconnect diagnostics, add `--import ./dist/instrument.js` to the `node` invocation. Set `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` to an OTLP/HTTP metrics receiver to collect the existing `sdk_memory_usage` gauges by worker and `WORKLOAD_REF`. `npm run start:kv` runs the KV workload.

## KV workload

KV setup, workers and teardown use one table per supervisor. If you run the phases as separate processes, set the same `SLO_KV_NAMESPACE` for those processes and a different value for each concurrent run. Setup recreates `test_<namespace>`; teardown drops it.

Setup fills IDs from zero up to `--kv.setup.prefill` (exclusive) in sequential batches of up to 1000 rows. The default 1000 rows fit in one request.

Set the read keyspace within the prefilled range. A successful read must return the requested row. The writer issues one UPSERT per logical write and counts success when the SDK confirms the commit. During the load window, errors and timeouts contribute to the SLO metrics. On shutdown, workers wait for in-flight requests on their original deadlines; a missing final reply or expiry of the shutdown budget leaves the run incomplete.
