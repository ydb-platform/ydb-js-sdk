# Concurrent KV increments

Run against a disposable database with the [SLO environment](SLO.md) configured.

```sh
npm run build
WORKLOAD_DURATION=60 node tests/slo/dist/index.js \
  --setup=kv-rmw.setup --worker=kv-rmw.write --teardown=kv-rmw.teardown
```

Four concurrent transactions compete for two counters at a target of 100 increments per second. Each round waits for its contenders so a transaction in retry backoff gets a chance to finish. The worker accepts `--kv-rmw.write.concurrency`, `--kv-rmw.write.rps` and `--kv-rmw.write.timeout` (5000 ms by default). Set `--kv-rmw.setup.counters` and `--kv-rmw.write.counters` to the same value to change the number of counters.

Each increment gets one UUID before the SDK starts retrying. The transaction writes the increment and its UUID to separate tables atomically. A retry that finds the UUID in the ledger skips the increment. The worker remembers every admitted operation until shutdown, so use a finite run duration.

The supervisor allows up to 30 seconds after the stop signal for the last round, verification and cleanup together. Changing the transaction timeout does not extend this deadline.

After the last round, one read-only snapshot checks every confirmed ID and each counter against its own ledger entries. An unsuccessful request counts against availability whether or not its increment committed. The same rule applies to operations that finish during shutdown. An unavailable snapshot leaves verification incomplete. A missing confirmed write, an unexpected entry or a wrong counter fails the integrity check.

`rmw_commits_without_ack_per_10k` counts increments present in the final snapshot despite the SDK returning an error, per 10,000 logical operations started. The report warns above 1 and marks values above 10 as critical. The metric is available only after successful verification. A retry that eventually returned success is a confirmed operation.
