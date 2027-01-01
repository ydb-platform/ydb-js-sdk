# YDB Database and Query Tool

## Try a product lookup

Import [Product stock lookup](workflows/database-catalog.json) and select an isolated test database.
Assign YDB credentials to the three database nodes.
Run the manual branch to create `n8n_sample_products`, set the stock for ID `9007199254740993` and read it back.
Verify that the ID is an exact string and the stock is 7.

For the chat branch, assign a credential with read access to that table to **Lookup stock** and configure the chat model.
The model receives the question and tool results. The example uses a hosted model that can charge for requests.
Ask “How many units of 9007199254740993 are in stock?”
Change the stock in **Set stock**, run the manual branch again and repeat the question.
Drop the sample table after testing if you created it for this example.

## Bind parameters

Use **YDB Database → Execute Query** in a workflow or connect **YDB Query Tool** to an agent.
Enter literal YQL in **Query** and place dynamic data in **Parameters**.
For example, use the following query with `{"id":"Uint64"}` in **Parameter Types**.

```sql
DECLARE $id AS Uint64;
SELECT title, stock FROM n8n_sample_products WHERE id = $id LIMIT 1;
```

Set **Parameters** to `={{ { id: $json.id } }}`, or use `={{ { id: $fromAI('id', 'Exact product ID', 'string') } }}` in the tool.
The tool executes the configured query in a read-only snapshot. Use a read-only credential and select only the columns the model needs.

Each input item runs a separate query.
Each result row becomes a linked item. An empty result set emits no items.
Queries with multiple result sets emit `{ resultSetIndex, row }` with zero-based indexes.
Statements without a result set emit `{ acknowledged: true }`.
Execute Query rejects incomplete results and queries that exceed **Maximum Result Rows**. A result error does not imply a write rolled back.
Select applies that limit in YQL. Both operations also cap the combined output at 10,000 rows and 8 MiB of JSON row data.

## Read and write rows

Use **List Tables** to list a directory and **Describe Table** to inspect column types, indexes and key order.
For **Select**, choose the columns to return and put equality conditions in **Match Columns**.
For example, `{"stock":null}` finds rows with SQL NULL in the stock column.

**Insert**, **Update**, **Delete** and **Upsert** bind each input item by column name using the live table schema.
Set **Row** to an expression to map fields.
Supply every primary key column. Delete accepts only key fields. Update requires at least one additional field.
Omitting a column on update or upsert leaves an existing value unchanged. An explicit `null` clears a nullable column.

**Bulk Upsert** groups consecutive items with the same fields into YQL batches of up to 1,000 items or 4 MiB of input JSON each.
Use one row per key in a batch.
Each batch commits separately and emits the count of acknowledged input items with their item links.
This counts submitted rows, including updates or deletes that matched no rows.
A failure reports the acknowledged prefix. Check the last batch in YDB before a retry because a missing acknowledgement can leave its outcome unknown.

## Value mapping

Append `?` to a parameter type to allow SQL NULL.
Use JSON booleans for Bool, numbers for Float and Double, and whole numbers for the 8-, 16- and 32-bit integer types.
Use decimal strings for Int64, Uint64, DyNumber and Decimal, for example `Decimal(12,2)`.
Int64 and Uint64 results are always strings.
Use strings for Utf8 and Uuid, base64 for binary String and Yson, and JSON values for Json and JsonDocument.
Both SQL NULL and a top-level JSON null become `null` in the workflow. On input, `null` means SQL NULL.
Use YQL to convert JSON to text when you need to preserve that distinction or large integers inside JSON.
Date and Date32 require an ISO calendar date without a time. Datetime, Timestamp, Interval and their extended variants use ISO text.
For other input types, bind supported scalar values and construct the desired value in YQL.

For date, time and interval columns use Node.js 26, or enable Temporal on every worker that runs Node.js 24.
See the [SDK Temporal setup](https://github.com/ydb-platform/ydb-js-sdk/blob/main/packages/value/README.md#temporal-setup) for runtime options.
