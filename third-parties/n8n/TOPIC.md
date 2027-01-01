# YDB Topic Writer and YDB Topic Reader

Use **YDB Topic Writer** to send messages from a workflow to a topic.
Use **YDB Topic Reader** to start a workflow when a consumer receives messages.
For table changes, select **Message Format → Table Changes (CDC)** in the reader and enter the changefeed path.
YDB publishes changes to the changefeed automatically, so this workflow needs only the reader.

## Send and inspect a job

Use an empty test database. If any sample name is in use, choose a different database. Create a topic and a consumer with YQL.

```sql
CREATE TOPIC n8n_jobs (CONSUMER n8n_worker);
```

Import [Publish and inspect YDB document jobs](workflows/topic-queue.json).
Select YDB credentials on both nodes and run **Queue job** from the manual branch.
Test **Read jobs** to preview the item with `payload.jobId` equal to `guide-42-v1`.
Activating the workflow reads the same job again and commits its offset after **Inspect job** succeeds.
Replace **Inspect job** with your handler before using this pattern with real data.

**YDB Topic Writer** sends one message per input item on a single writer.
Use the entire JSON item or a UTF-8 text expression and optional metadata with string values.
Select **Automatic** to let YDB choose the partition, or **Partition** to send the entire batch to a specific partition ID.
Each returned item links to its input and confirms acknowledgement.
The operation can commit a prefix of the batch before an error.
A lost response or cancellation leaves outstanding writes uncertain. Include a stable job ID and handle duplicates when retrying.

**YDB Topic Reader** reads one batch at a time from an existing consumer.
Each item has the topic, partition, offset, producer, sequence number (`seqNo`), UTF-8 metadata and decoded `payload`.
Partition IDs, offsets, sequence numbers and JSON integers outside the safe JavaScript range are strings.
Use an independent preview consumer on a live topic to prevent a test session from taking partitions from active workers.
Manual runs release their reader without committing.

Published workflows require engine v1. Engine v2 cannot notify a trigger when a run finishes.
Only a successful run can advance offsets. A failed, suspended, missing or timed-out result stops the reader and signals n8n to reactivate it.
The trigger waits up to one hour for completion and commit. Stopping the trigger does not cancel a running workflow.
If the run handles an error and returns success, the trigger commits its batch.
Use idempotent downstream operations because a crash or partition reassignment can cause replay after a side effect.
Invalid JSON and unsupported changefeed formats stop delivery. Correct the consumer configuration or handle the offending message before resuming.

## Read a changefeed

Create a row table and a native JSON changefeed with new images.

```sql
CREATE TABLE n8n_cdc_manuals (id Uint64 NOT NULL, content Utf8, PRIMARY KEY (id));
ALTER TABLE n8n_cdc_manuals ADD CHANGEFEED updates WITH (FORMAT = "JSON", MODE = "NEW_IMAGE");
ALTER TOPIC `n8n_cdc_manuals/updates` ADD CONSUMER n8n_indexer;
```

Import [Inspect table changes](workflows/topic-cdc.json), assign the credential and activate the workflow.
Run the following statements separately to produce two changes.

```sql
UPSERT INTO n8n_cdc_manuals (id, content) VALUES (9007199254740993ul, "Guide"u);
DELETE FROM n8n_cdc_manuals WHERE id = 9007199254740993ul;
```

Expect an `update` with the guide and an `erase` with the same exact ID.
The trigger keeps the full change in `payload` and exposes the primary key array in `key`.
If you enable resolved timestamps on a different feed, route `resolved` events separately because they have no row key.

Disable the example workflows before dropping the dedicated topic and table.
Dropping the source table also removes its changefeed.
