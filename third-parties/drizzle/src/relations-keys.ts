import { type SQL, aliasedTableColumn, getTableName, sql } from 'drizzle-orm'
import type { AnyRelation, RelationsBuilderColumnBase } from 'drizzle-orm/relations'
import { YdbColumn } from './columns.js'
import { type YdbTable, checkTable } from './table.js'

export function keyColumns(columns: RelationsBuilderColumnBase[]) {
	return columns.map(({ _: { column } }) => {
		if (!(column instanceof YdbColumn)) throw new TypeError('Expected a YDB relation key')
		return column
	})
}

export function joinAlias(table: YdbTable, name: string) {
	return getTableName(table) === name ? name + '_' : name
}

export function joinKeys(keys: (YdbColumn | SQL)[], target: string[], alias: string) {
	if (!keys.length || keys.length !== target.length)
		throw new Error('Expected matching YDB relation keys')
	return sql.join(
		keys.map(
			(field, i) => sql`${field} = ${sql.identifier(alias)}.${sql.identifier(target[i]!)}`
		),
		sql` AND `
	)
}

// For a junction, the keys that identify the parent belong to the link, not the child.
export function parentKeys(table: YdbTable, relation: AnyRelation, source: SQL) {
	let keys = keyColumns(relation.targetColumns)
	if (relation.through) {
		let junction = relation.throughTable
		checkTable(junction)
		let name = joinAlias(table, 'junction')
		let on = joinKeys(
			keys,
			keyColumns(relation.through.target).map((field) => field.name),
			name
		)
		source.append(sql` INNER JOIN ${junction} AS ${sql.identifier(name)} ON ${on}`)
		keys = keyColumns(relation.through.source).map((field) => aliasedTableColumn(field, name))
	}

	return keys
}
