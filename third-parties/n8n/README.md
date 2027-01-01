# YDB nodes for self-hosted n8n

Use the YDB JavaScript SDK v7 from a self-hosted n8n instance.
The package is ESM only. Use Node.js 24.22.3 or later on the 24.x line, or Node.js 26.13.1 or later.
The development target is n8n 2.50.23 with `n8n-workflow` 2.50.16.

## Choose a workflow

- [Remember a conversation](#remember-a-conversation)
- [Search manuals and product data](SEARCH.md)
- [Query and write tables or expose a read-only query to an agent](DATABASE.md)
- [Publish jobs and consume topics or changefeeds](TOPIC.md)
- [Limit concurrent sub-workflows with a mutex or semaphore](COORDINATION.md)
- [Build a support agent, compare search modes, process changefeeds and cache answers](WORKFLOWS.md)

## Install from a checkout

Run these commands from the repository root with npm 11.
Use a clean checkout and build the workspace dependencies before packing the extension.

```sh
npm ci
npm run build -- --filter=@ydbjs/n8n-nodes-ydb...
archive=$(npm pack --silent -w @ydbjs/n8n-nodes-ydb)
npm install --engine-strict --prefer-online --prefix "$HOME/.n8n/nodes" "$PWD/$archive" n8n-workflow@2.50.16
```

The v7 alpha package pins its direct SDK dependencies. If you have an older lockfile, check `npm ls @ydbjs/core @ydbjs/query @ydbjs/api` in the nodes directory.
The deprecated `7.0.0-alpha.33` packages belong to an incompatible release. Use the supported Node.js version and install in a clean nodes directory before switching workers.

Install the same archive on each worker and restart n8n.
Use the nodes directory of the n8n service user if it differs from the path above.
Do not enable a workflow before assigning its credentials.

## Connect to YDB

For a **YDB** credential with a token, username and password or service account key, enter a connection string such as `grpcs://host:2135/database`.
Use the endpoint and database path from your cluster or Yandex Cloud.
For a private CA, paste the PEM certificate in the credential.
For **Yandex Cloud Service Account Key**, paste the authorized key in JSON format.
The Yandex Cloud provider exchanges the authorized key for an IAM token and refreshes it. If you already have a token, select Access Token.
Only use anonymous access with an isolated development instance such as `grpc://localhost:2136/local`.
The worker must reach the addresses returned by YDB discovery.
When testing on a host where `localhost` resolves to IPv6 but the local YDB container listens only on IPv4, start n8n with `NODEJS_PREFER_IPV4=true`.
In separate containers, configure a network address that the n8n worker can reach for both the initial endpoint and discovered nodes.
Test the connection with the built-in credential check. It runs `SELECT 1`.
Grant each credential the permissions needed by the connected nodes.

### Use the service account attached to the host

On a trusted installation, set `N8N_YDB_METADATA_CONNECTION_STRING` to the same `grpcs://host:2135/database` on the n8n server and all workers, then restart them.
Select **Metadata** under **Authentication**. No key or token is stored in the credential.
The SDK obtains a token for the service account of the machine running the node. Credential tests and triggers may run on different machines from workflow steps.
Grant the service account only the permissions needed by the workflows. Anyone who can create and use this credential can act with those permissions.
Leave the variable unset to disable this mode. The server controls the database address and TLS trust roots.

## Remember a conversation

Import [Support chat with YDB memory](workflows/chat-memory.json).
Assign your YDB and chat model credentials, or replace the model with a local one.
The configured model receives the conversation context and may charge for requests.
Save the workflow, open chat and send “My model is Travel T2.” Then ask “Which model do I have?” in the same session and in a new one.

**YDB Chat Memory** keeps messages under an application, tenant and session ID.
Use an authenticated tenant and session identifier when serving more than one user.
AI sub-nodes resolve expressions against the first input item. Run one chat session per invocation.
Share all three keys between the agent and Chat Memory Manager to read or clear the same conversation.
Chat Memory Manager deletes the last N messages by clearing and rewriting the visible history.
Clearing a history larger than the context window fails to protect older messages. Increase the window or delete the scoped rows with a separate administrative query.
Pause concurrent writers during a rewrite. n8n submits the replacement messages separately and their retention starts again.

Chat Memory preserves the message metadata used by **Hide Message in Chat**. Hidden messages can still be part of the model context.
Early preview records with only `role` and `content` lack this flag. Use a new table or migrate them from a source that preserves visibility.

The default table is `n8n_chat_history`. The tutorial uses a separate `n8n_chat_demo` table.
The first execution needs schema creation rights when **Create Table If Missing** is enabled.
Turn it off after setup to use a data-only account.
Writes append a turn in one transaction. Reads return up to twice the configured window length in messages.
Retention applies at write time. Zero keeps messages until cleared. Expired messages are excluded before YDB removes them.
A lost commit reply can leave a turn stored even if the workflow reports an error.
To remove the example data, drop only the dedicated demo table after disabling the workflow.
