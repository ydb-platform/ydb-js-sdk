# Concurrent transactional KV workload

Build the workload from the repository root and run it against a disposable YDB database.

```sh
npm --prefix tests/slo run build
WORKLOAD_DURATION=60 node tests/slo/dist/index.js \
  --setup=kv-rmw.setup --worker=kv-rmw.write --teardown=kv-rmw.teardown
```

Set `YDB_CONNECTION_STRING` and the [SLO telemetry environment](SLO.md) as for the ordinary KV workload. Each supervisor creates its own counter and ledger tables. Set `SLO_KV_NAMESPACE` to an unused alphanumeric identifier if you need predictable table names. Setup rolls back tables it created if a name is already in use.

Each operation reads and increments a counter and records its ID in one serializable transaction. On retry the worker uses the same ID. A matching ledger entry means the operation already committed. Any conflicting entry fails the run.

By default, four concurrent transactions contend on two counters, with a target of 100 operations per second and a 5000 ms transaction timeout. Override these with `--kv-rmw.write.concurrency`, `--kv-rmw.write.rps` and `--kv-rmw.write.timeout`. To change the number of counters, pass the same value to `--kv-rmw.setup.counters` and `--kv-rmw.write.counters`. Each round waits for its contenders before admitting the next round.

At shutdown the worker settles admitted transactions, then reads both tables in one independent snapshot. Every confirmed ID must be present exactly once with its original generation, counter and delta. A failed request counts as an operation error. While admission is open, the worker continues with a new ID, and the snapshot may omit the failed ID. After admission stops, a request already in flight keeps its original operation budget. If its reply is lost, the snapshot must contain exactly one matching ledger entry. The verifier checks each counter's value and version against the entries actually present.

Unexpected IDs, missing confirmed IDs and mismatched data fail the integrity check. An unavailable snapshot, a missing entry for an unacknowledged operation that settled during shutdown, or a run with no admitted operations is reported as incomplete. A run can reconcile successfully even when no requests returned success. Use successful throughput and availability to assess that case. The worker keeps one expected entry per admitted operation for the duration of the run. Use a finite duration for unattended runs.

The existing `sdk_operations_total` metric counts logical writes. `sdk_retry_attempts_total` counts outer SDK attempts, including attempts that fail before the transaction body starts. PRs labeled `SLO` run this scenario under Node and Bun.
