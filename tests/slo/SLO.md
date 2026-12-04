# Local Topic workload

Run against a disposable single-database YDB instance. Setup drops and recreates `slo-topic` and its consumer `slo-consumer`; teardown drops the topic. Use a separate database or topic name for each simultaneous run.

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

`start:topic` runs ten producers at 100 writes/s in total. Each producer writes to its own partition. After its first observation of a producer, the reader checks that sequence numbers are contiguous. Redeliveries below the expected number are counted as duplicates. The reader commits each checked batch before starting the next one.

A forward gap makes the supervisor stop the run, execute teardown and exit nonzero. Other unexpected worker exits use the supervisor’s normal restart policy. A replacement reader establishes a fresh baseline. A zero exit covers the observed sequences. Messages before the first observation and the unread tail at shutdown lie outside this check.

To change the load or topic, run the supervisor directly and give setup, both workers and teardown the same topic. The reader's consumer and the writer's partition count must match setup.

```sh
WORKLOAD_DURATION=30 node ./dist/index.js \
  --setup=topic.setup --topic.setup.topic=local-slo --topic.setup.partitions=2 \
  --worker=topic.write --topic.write.topic=local-slo --topic.write.partitions=2 --topic.write.rps=20 --topic.write.size=256 \
  --worker=topic.read --topic.read.topic=local-slo \
  --teardown=topic.teardown --topic.teardown.topic=local-slo
```

For worker-local Topic session, partition and reconnect diagnostics, add `--import ./dist/instrument.js` to the `node` invocation. Set `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` to an OTLP/HTTP metrics receiver to collect the existing `sdk_memory_usage` gauges by worker and `WORKLOAD_REF`. `npm run start:kv` runs the KV workload.

## KV workload

KV setup, workers and teardown use one table per supervisor. If you run the phases as separate processes, set the same `SLO_KV_NAMESPACE` for those processes and a different value for each concurrent run. Setup recreates `test_<namespace>`; teardown drops it.

Set the read keyspace within the prefilled range. A successful read must return the requested row. The writer also reads back acknowledged data at a reserved key and verifies its fields. A mismatch fails the integrity check. SDK errors and timeouts contribute to availability and successful throughput in the SLO report while the workload continues. If the run cannot verify an acknowledged row or finishes without any verified work, it reports incomplete verification. On stop, KV workers stop admitting operations and wait for outstanding queries on their original request deadlines. The writer also finishes reading back an acknowledged control row. An unresolved final operation or expiry of the supervisor’s five-second shutdown budget leaves verification incomplete.
