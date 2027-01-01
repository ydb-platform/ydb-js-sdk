import { fulltextIndex, text, uint32, ydbTable } from '@ydbjs/drizzle/core'

export let docs = ydbTable(
	'docs',
	{ id: uint32().primaryKey(), tenant: uint32(), body: text() },
	(t) => [
		fulltextIndex('by_tenant', { mode: 'plain' }).on(t.tenant, t.body),
		fulltextIndex('by_body', { ranking: 'bm25', stemming: 'english' }).on(t.body),
	]
)
// @ts-expect-error The final column must be text.
fulltextIndex('bad').on(docs.body, docs.tenant)
// @ts-expect-error Ranking requires a relevance index.
fulltextIndex('bad', { mode: 'plain', ranking: 'bm25' })
// @ts-expect-error The tokenizer must be supported by this dialect.
fulltextIndex('bad', { tokenizer: 'other' })

// @ts-expect-error Analyzer options cannot contain unknown keys.
fulltextIndex('bad', { lowercase: true, language: 'uk' })
