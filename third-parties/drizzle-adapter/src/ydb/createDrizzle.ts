import type { Driver } from '@ydbjs/core'
import type { QueryClient } from '@ydbjs/query'
import { DefaultLogger, type Logger } from 'drizzle-orm/logger'
import { createTableRelationsHelpers, extractTablesRelationalConfig } from 'drizzle-orm/relations'
import type { Casing } from 'drizzle-orm/utils'
import { YdbDialect } from './dialect.js'
import { YdbDriver, type YdbDriverOptions, type YdbExecutor } from './driver.js'
import type {
	YdbSchemaDefinition,
	YdbSchemaRelations,
	YdbSchemaWithoutTables,
} from '../ydb-core/schema.types.js'
import { YdbSession } from '../ydb-core/session.js'
import { YdbDatabase } from '../ydb-core/db.js'

export interface YdbDrizzleConfig<
	TSchemaDefinition extends YdbSchemaDefinition = YdbSchemaWithoutTables,
> {
	casing?: Casing | undefined
	logger?: boolean | Logger | undefined
	/** Exact schema object that powers typed queries like `db.query.users.findMany()`. */
	schema?: TSchemaDefinition | undefined
}

export type YdbDrizzleOptions<
	TSchemaDefinition extends YdbSchemaDefinition = YdbSchemaWithoutTables,
> = YdbDrizzleConfig<TSchemaDefinition> & YdbDriverOptions

export type YdbDrizzleDatabase<
	TSchemaDefinition extends YdbSchemaDefinition = YdbSchemaWithoutTables,
> = YdbDatabase<TSchemaDefinition, YdbSchemaRelations<TSchemaDefinition>> & {
	readonly $client: YdbDriver
}

type Source = Driver | QueryClient | string

export function createDrizzle<T extends YdbSchemaDefinition = YdbSchemaWithoutTables>(
	source: Source,
	config?: YdbDrizzleConfig<T>
): YdbDrizzleDatabase<T>
export function createDrizzle<T extends YdbSchemaDefinition = YdbSchemaWithoutTables>(
	options: YdbDrizzleOptions<T>
): YdbDrizzleDatabase<T>
export function createDrizzle<T extends YdbSchemaDefinition = YdbSchemaWithoutTables>(
	source: Source | YdbDrizzleOptions<T>,
	config?: YdbDrizzleConfig<T>
): YdbDrizzleDatabase<T> {
	let options =
		source && typeof source === 'object' && 'connectionString' in source ? source : config
	return buildDatabase(options, () => new YdbDriver(source))
}

export let drizzle = createDrizzle

export function createDatabase<T extends YdbSchemaDefinition = YdbSchemaWithoutTables>(
	executor: YdbExecutor,
	config?: YdbDrizzleConfig<T>
) {
	return buildDatabase(config, () => executor)
}

function buildDatabase<TSchemaDefinition extends YdbSchemaDefinition, E extends YdbExecutor>(
	config: YdbDrizzleConfig<TSchemaDefinition> = {},
	connect: () => E
) {
	let dialect = new YdbDialect(config.casing === undefined ? {} : { casing: config.casing })

	let logger = config.logger === true ? new DefaultLogger() : config.logger

	let schema
	if (config.schema) {
		let { tables, tableNamesMap } = extractTablesRelationalConfig(
			config.schema,
			createTableRelationsHelpers
		)
		schema = {
			fullSchema: config.schema,
			schema: tables as YdbSchemaRelations<TSchemaDefinition>,
			tableNamesMap,
		}
	}

	// Read the application configuration before acquiring a pool that needs async cleanup.
	let executor = connect()
	let session = new YdbSession(executor, dialect, logger ? { logger } : {})
	return Object.assign(new YdbDatabase<TSchemaDefinition>(dialect, session, schema), {
		$client: executor,
	})
}
