# Keep a second table current with YDB change events

The [manual projection workflow](workflows/template-cdc.json) copies the latest text for each manual into a separate YDB table.
Deleting a manual clears the text and leaves a marker that prevents a late job from restoring the old content.
YDB Topic Reader receives table changes in **Table Changes (CDC)** mode. YDB Database applies them to the projection without an embedding service.

## Set up the example

Use an empty test database. Pick another database if any of the example table names already exists.
Run each statement separately with schema creation rights.

```sql
CREATE TABLE n8n_projection_source (
    id Uint64 NOT NULL,
    content Utf8 NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE n8n_cdc_projection (
    id Uint64 NOT NULL,
    source_partition Uint64 NOT NULL,
    source_offset Uint64 NOT NULL,
    deleted Bool NOT NULL,
    content Utf8,
    PRIMARY KEY (id)
);

ALTER TABLE n8n_projection_source ADD CHANGEFEED updates
    WITH (FORMAT = "JSON", MODE = "NEW_IMAGE");

ALTER TOPIC `n8n_projection_source/updates` ADD CONSUMER n8n_projection;
```

Import the workflow and select credentials for both nodes.
The trigger needs to read the changefeed as the configured consumer.
The database node needs to read and update the projection.
Publish the workflow on engine v1 before writing any manuals.
For a source table with existing data, plan an initial scan and verify that the feed retains events long enough for the consumer to catch up.

## Check updates, replay and deletion

Run each statement separately. Wait for the workflow to finish after each change.

```sql
UPSERT INTO n8n_projection_source (id, content) VALUES (9007199254740993ul, "Restore a backup"u);
UPSERT INTO n8n_projection_source (id, content) VALUES (9007199254740993ul, "Restore"u);
DELETE FROM n8n_projection_source WHERE id = 9007199254740993ul;
```

Read the visible manuals and the underlying revision after each run.

```sql
SELECT id, content FROM n8n_cdc_projection WHERE NOT deleted;
SELECT id, source_partition, source_offset, deleted, content FROM n8n_cdc_projection;
```

The first query returns the longer text, then the shorter text, then no rows.
The second query retains the deletion offset with `deleted = true` and `content = NULL`.
Replay the first event by pinning its original trigger output in the editor and executing **Apply newer revisions** again.
The deleted manual must stay absent from the first query.

## Ordering and cleanup

The database node reads the stored offset and applies a newer value in a single conditional UPSERT.
The data and offset change together even when n8n loses the reply and retries the event.
Keep the deletion marker while older messages or jobs can still arrive.

This template relies on [changefeed ordering by primary key](https://ydb.tech/docs/en/concepts/cdc) and a single, uninterrupted feed with stable partition assignments.
The query rejects offsets from a different partition for the same key.
If you recreate the feed or change partitioning, rebuild the projection from a consistent source snapshot before resuming.
Do not compare offsets from separate feeds or enable resolved timestamp markers in this example.

Disable the workflow before deleting the dedicated sample tables.
Remove only the tables you created for this example. Removing the source table also removes the feed.
