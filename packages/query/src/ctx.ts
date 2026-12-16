import { AsyncLocalStorage } from 'node:async_hooks'
import type { Abortable } from 'node:events'

import type { QueryClient, QueryExecutor, Transaction } from './client.js'
import type { SQLClient, TX } from './index.js'

type Context = Abortable & { client: QueryClient; executor: QueryExecutor }

export let ctx = new AsyncLocalStorage<Context>()

export let clients = new WeakMap<SQLClient, QueryClient>()
export let transactions = new WeakMap<TX, Transaction>()
