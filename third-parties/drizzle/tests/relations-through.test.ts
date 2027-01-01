import { defineRelations, sql } from 'drizzle-orm'
import { expect, inject, test } from 'vitest'

import {
	type YdbTable,
	boolean,
	createTable,
	primaryKey,
	text,
	uint64,
	ydbTable,
} from '../src/core.ts'
import { drizzle } from '../src/index.ts'

test('many-to-many queries page each composite parent separately and infer the reverse path', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let people = ydbTable(
		'people_' + suffix,
		{
			tenant: uint64('tenant_id').notNull(),
			id: uint64('person_id').notNull(),
			name: text('full_name').notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let groups = ydbTable('groups_' + suffix, {
		id: uint64('group_id').primaryKey(),
		name: text('__parent0').notNull(),
		visible: boolean().notNull(),
	})
	let memberships = ydbTable(
		'memberships_' + suffix,
		{
			tenant: uint64('tenant_id').notNull(),
			person: uint64('person_id').notNull(),
			group: uint64('group_id').notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.person, t.group] })]
	)
	let relations = defineRelations({ people, groups, memberships }, (r) => ({
		people: {
			groups: r.many.groups({
				from: [
					r.people.tenant.through(r.memberships.tenant),
					r.people.id.through(r.memberships.person),
				],
				to: r.groups.id.through(r.memberships.group),
				where: { visible: true },
			}),
		},
		groups: { people: r.many.people() },
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	let tables: YdbTable[] = [people, groups, memberships]
	let id = 9007199254740993n
	try {
		await Promise.all(tables.map((table) => db.execute(createTable(table), { signal })))
		await db
			.insert(people)
			.values([
				{ tenant: 1n, id, name: 'Ada' },
				{ tenant: 2n, id, name: 'Bob' },
				{ tenant: 1n, id: 8n, name: 'Lin' },
				{ tenant: 2n, id: 9n, name: 'Eve' },
			])
			.execute({ signal })
		await db
			.insert(groups)
			.values([
				{ id: 10n, name: 'Cats', visible: true },
				{ id: 11n, name: 'Dogs', visible: true },
				{ id: 12n, name: 'Birds', visible: false },
				{ id: 13n, name: 'Goats', visible: true },
				{ id: 14n, name: 'Fish', visible: true },
				{ id: 15n, name: 'Other', visible: true },
			])
			.execute({ signal })
		await db
			.insert(memberships)
			.values([
				{ tenant: 1n, person: id, group: 10n },
				{ tenant: 1n, person: id, group: 11n },
				{ tenant: 1n, person: id, group: 12n },
				{ tenant: 1n, person: id, group: 13n },
				{ tenant: 2n, person: id, group: 10n },
				{ tenant: 2n, person: id, group: 12n },
				{ tenant: 2n, person: id, group: 13n },
				{ tenant: 2n, person: id, group: 14n },
				{ tenant: 1n, person: 8n, group: 11n },
				{ tenant: 2n, person: 9n, group: 99n },
				{ tenant: 3n, person: id, group: 15n },
			])
			.execute({ signal })

		let page = db.query.people.findMany({
			columns: { name: true },
			orderBy: { name: 'asc' },
			with: {
				groups: {
					columns: {},
					extras: { name: (group) => sql<string>`${group.name}` },
					orderBy: { id: 'asc' },
					offset: 1,
					limit: 1,
					with: {
						people: {
							columns: { name: true },
							orderBy: { name: 'asc' },
							offset: 1,
							limit: 1,
						},
					},
				},
			},
		})
		expect(await page.execute({ signal })).toEqual([
			{ name: 'Ada', groups: [{ name: 'Dogs', people: [{ name: 'Lin' }] }] },
			{ name: 'Bob', groups: [{ name: 'Goats', people: [{ name: 'Bob' }] }] },
			{ name: 'Eve', groups: [] },
			{ name: 'Lin', groups: [] },
		])
		let reverse = await db.query.groups
			.findMany({
				columns: { name: true },
				orderBy: { id: 'asc' },
				where: { id: { in: [10n, 12n, 15n] } },
				with: { people: { columns: { name: true }, where: { tenant: 2n } } },
			})
			.execute({ signal })
		expect(reverse).toEqual([
			{ name: 'Cats', people: [{ name: 'Bob' }] },
			{ name: 'Birds', people: [] },
			{ name: 'Other', people: [] },
		])
	} finally {
		await Promise.all(
			tables.map((table) => db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 }))
		)
	}
})

test('self-relations share a tenant key and retain one result per matching link', async ({
	signal,
}) => {
	let suffix = crypto.randomUUID().replaceAll('-', '')
	let people = ydbTable(
		'people_' + suffix,
		{
			tenant: uint64().notNull(),
			id: uint64().notNull(),
			name: text().notNull(),
		},
		(t) => [primaryKey({ columns: [t.tenant, t.id] })]
	)
	let links = ydbTable('links_' + suffix, {
		id: uint64().primaryKey(),
		tenant: uint64().notNull(),
		author: uint64().notNull(),
		target: uint64(),
	})
	let relations = defineRelations({ people, links }, (r) => ({
		people: {
			following: r.many.people({
				alias: 'follows',
				from: [
					r.people.tenant.through(r.links.tenant),
					r.people.id.through(r.links.author),
				],
				to: [r.people.tenant.through(r.links.tenant), r.people.id.through(r.links.target)],
			}),
			followers: r.many.people({ alias: 'follows' }),
			admins: r.many.people({
				alias: 'admin',
				from: r.people.tenant,
				to: r.people.tenant,
				where: { name: 'Ada' },
			}),
			administers: r.many.people({ alias: 'admin' }),
		},
	}))
	await using db = drizzle(inject('connectionString'), { relations })
	let tables: YdbTable[] = [people, links]
	try {
		await Promise.all(tables.map((table) => db.execute(createTable(table), { signal })))
		await db
			.insert(people)
			.values([
				{ tenant: 1n, id: 1n, name: 'Ada' },
				{ tenant: 1n, id: 2n, name: 'Bob' },
				{ tenant: 1n, id: 3n, name: 'Lin' },
				{ tenant: 2n, id: 1n, name: 'Other Ada' },
				{ tenant: 2n, id: 2n, name: 'Other Bob' },
			])
			.execute({ signal })
		await db
			.insert(links)
			.values([
				{ id: 1n, tenant: 1n, author: 1n, target: 2n },
				{ id: 2n, tenant: 1n, author: 1n, target: 2n },
				{ id: 3n, tenant: 1n, author: 2n, target: 1n },
				{ id: 4n, tenant: 1n, author: 3n, target: 1n },
				{ id: 5n, tenant: 2n, author: 1n, target: 2n },
				{ id: 6n, tenant: 1n, author: 1n, target: null },
			])
			.execute({ signal })
		let columns = { name: true } as const
		let result = await db.query.people
			.findFirst({
				columns: {},
				where: { tenant: 1n, id: 1n },
				with: {
					following: { columns },
					followers: { columns, orderBy: { name: 'asc' } },
				},
			})
			.execute({ signal })
		expect(result).toEqual({
			following: [{ name: 'Bob' }, { name: 'Bob' }],
			followers: [{ name: 'Bob' }, { name: 'Lin' }],
		})

		let tenant = await db.query.people
			.findMany({
				columns,
				where: { tenant: 1n },
				orderBy: { id: 'asc' },
				with: { administers: { columns, orderBy: { id: 'asc' } } },
			})
			.execute({ signal })
		expect(tenant).toEqual([
			{ name: 'Ada', administers: [{ name: 'Ada' }, { name: 'Bob' }, { name: 'Lin' }] },
			{ name: 'Bob', administers: [] },
			{ name: 'Lin', administers: [] },
		])
	} finally {
		await Promise.all(
			tables.map((table) => db.execute(sql`DROP TABLE IF EXISTS ${table}`, { timeout: 5000 }))
		)
	}
})
