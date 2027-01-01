import { fulltextIndex, fulltextMatch, text, uint64, ydbTable } from '@ydbjs/drizzle/core'

let ngram = { minLength: 2, maxLength: 6, edge: true }
let docs = ydbTable('docs', { id: uint64().primaryKey(), body: text() }, (t) => [
	fulltextIndex('ft', { mode: 'plain', ngram }).on(t.body),
])
fulltextMatch(docs.body, 'sea%', { mode: 'wildcard' })
// @ts-expect-error Wildcard mode does not combine keyword terms.
fulltextMatch(docs.body, 'sea%', { mode: 'wildcard', defaultOperator: 'or' })
// @ts-expect-error Stemming and n-grams are mutually exclusive.
fulltextIndex('bad', { ngram, stemming: 'english' })
// @ts-expect-error Both n-gram bounds are required.
fulltextIndex('bad', { ngram: { minLength: 2 } })
