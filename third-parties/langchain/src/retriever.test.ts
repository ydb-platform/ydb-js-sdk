import { Document } from '@langchain/core/documents'
import { expect, test } from 'vitest'

import { YDBRetriever } from './index.ts'

test('a retriever preserves rank and exposes only mapped fields to LangChain', async () => {
	let events: string[] = []

	let retriever = new YDBRetriever({
		async search(text) {
			return [
				{ id: 'b', body: text, source: 'docs', private: 'internal' },
				{ id: 'a', body: 'second', source: 'wiki', private: 'internal' },
			]
		},

		document: ({ id, body, source }) => ({
			id,
			pageContent: body,
			metadata: { source },
		}),
	})

	let docs = await retriever.invoke('backup', {
		callbacks: [
			{
				handleRetrieverStart() {
					events.push('start')
				},
				handleRetrieverEnd() {
					events.push('end')
				},
			},
		],
	})

	expect(events).toEqual(['start', 'end'])
	expect(docs[0]).toBeInstanceOf(Document)
	expect(docs.map((doc) => doc.id)).toEqual(['b', 'a'])
	expect(docs[0]!.pageContent).toBe('backup')
	expect(docs[0]!.metadata).toEqual({ source: 'docs' })
})

test('invalid input and an already aborted invocation cannot start a search', async () => {
	let calls = 0

	let retriever = new YDBRetriever({
		async search() {
			calls++
			return []
		},
		document: () => {
			throw new Error('unexpected document')
		},
	})

	await expect(retriever.invoke('   ')).rejects.toThrow(/Unicode/)
	// @ts-expect-error JavaScript callers can supply untrusted structured data.
	await expect(retriever.invoke({ text: 'backup', table: 'other' })).rejects.toThrow(/Unicode/)

	await expect(retriever.invoke('backup', { signal: AbortSignal.abort() })).rejects.toMatchObject(
		{ name: 'AbortError' }
	)

	expect(calls).toBe(0)
})

test('concurrent calls isolate cancellation when an embedding provider ignores the signal', async () => {
	let entered = Promise.withResolvers<AbortSignal>()
	let release = Promise.withResolvers<void>()
	let controller = new AbortController()

	let retriever = new YDBRetriever({
		async search(text, signal) {
			if (text === 'first') {
				entered.resolve(signal)
			}

			await release.promise
			signal.throwIfAborted()
			return [text]
		},
		document: (text) => ({ id: text, pageContent: text, metadata: {} }),
	})

	let first = retriever.invoke('first', { signal: controller.signal })
	let signal = await entered.promise
	let second = retriever.invoke('second', { timeout: 5000 })

	try {
		controller.abort()
		expect(signal.aborted).toBe(true)
		await expect(first).rejects.toMatchObject({ name: 'AbortError' })
	} finally {
		release.resolve()
	}

	expect((await second)[0]?.id).toBe('second')
})

test('a Runnable pipeline distinguishes empty results from search failures', async () => {
	let failure = new Error('retrieval unavailable')

	let retriever = new YDBRetriever({
		async search(text) {
			if (text === 'bad') {
				throw failure
			}

			return []
		},
		document: () => {
			throw new Error('unexpected document')
		},
	})

	let count = retriever.pipe((docs) => docs.length)

	expect(await count.invoke('empty')).toBe(0)
	await expect(count.invoke('bad')).rejects.toBe(failure)
})

test('a malformed mapping rejects the entire retrieval', async () => {
	let retriever = new YDBRetriever({
		async search() {
			return ['valid', '']
		},
		document: (id) => ({ id, pageContent: 'text', metadata: {} }),
	})

	await expect(retriever.invoke('backup')).rejects.toThrow(/document ID/)
})
