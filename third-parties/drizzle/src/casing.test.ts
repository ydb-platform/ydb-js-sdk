import { getTableColumns, getTableName } from 'drizzle-orm'
import { expect, test } from 'vitest'
import {
	camelCase,
	createTable,
	index,
	int32,
	snakeCase,
	text,
	ydbTable,
	ydbTableCreator,
} from './core.ts'
import { compile } from './dialect.ts'

test('casing changes inferred column names only, without mutating shared column builders', () => {
	let fields = { userId: int32().primaryKey(), displayName: text('LegacyName') }
	let snake = snakeCase.table('UserProfiles', fields, (t) => [
		index('byName').on(t.displayName).cover(t.userId),
	])
	let plain = ydbTable('UserProfiles', fields)
	expect(getTableName(snake)).toBe('UserProfiles')
	expect(Object.keys(getTableColumns(snake))).toEqual(['userId', 'displayName'])
	expect(snake.userId.name).toBe('user_id')
	expect(snake.displayName.name).toBe('LegacyName')
	expect(plain.userId.name).toBe('userId')
	expect(camelCase.table('a', { user_id: int32() }).user_id.name).toBe('userId')
	let query = compile(createTable(snake)).sql
	expect(query).toContain('PRIMARY KEY (`user_id`)')
	expect(query).toContain('ON (`LegacyName`) COVER (`user_id`)')
})

test('casing rejects ambiguous column names before constructing queries', () => {
	expect(() => snakeCase.table('users', { ownerId: int32(), owner_id: int32() })).toThrow(
		/Duplicate column/u
	)
	expect(() => snakeCase.table('users', { other: int32('owner_id'), ownerId: int32() })).toThrow(
		/Duplicate column/u
	)
	expect(() => ydbTableCreator((name) => name, 'unsupported' as never)).toThrow(/snake_case/u)
	let unnamed = ydbTableCreator(() => '')
	expect(() => unnamed('users', { id: int32() })).toThrow(/non-empty table name/u)
	expect(() => snakeCase.table('users', { '': text() })).toThrow(/explicit name/u)
	// @ts-expect-error A JavaScript caller may provide a prefix instead of a function.
	expect(() => ydbTableCreator('app_')).toThrow(/naming function/u)
})
