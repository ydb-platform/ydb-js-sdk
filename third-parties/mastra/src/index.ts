import { createTool } from '@mastra/core/tools'
import { abortable } from '@ydbjs/abortable'
import { z } from 'zod/v4'

export type SearchToolOptions<Hit, Id extends string> = {
	id: Id
	description: string
	/** Maximum input length in UTF-16 code units, including whitespace. Defaults to 4096. */
	maxQueryLength?: number

	search: (text: string, signal: AbortSignal) => Promise<readonly Hit[]>
	passage: (hit: Hit) => { id: string; text: string }
	/** Explicitly select scalar values that the model may see. */
	metadata?: (hit: Hit) => Record<string, string | number | boolean | null>
}

let outputSchema = z.array(
	z.object({
		id: z.string().min(1),
		text: z.string(),
		metadata: z
			.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
			.optional(),
	})
)

/** Bind the collection and mandatory filters in application code. The agent supplies only text. */
export function createYDBSearchTool<Hit, Id extends string>(options: SearchToolOptions<Hit, Id>) {
	let { id, description, maxQueryLength = 4096, search, passage, metadata } = options

	if (!Number.isSafeInteger(maxQueryLength) || maxQueryLength < 1) {
		throw new RangeError('maxQueryLength must be a positive safe integer')
	}

	let inputSchema = z.strictObject({
		text: z
			.string()
			.min(1)
			.max(maxQueryLength)
			.refine((text) => {
				return (
					text.length <= maxQueryLength && text.trim().length > 0 && text.isWellFormed()
				)
			}),
	})

	return createTool({
		id,
		description,
		inputSchema,
		outputSchema,

		execute: async (input, { abortSignal }) => {
			let signal = abortSignal ?? new AbortController().signal
			signal.throwIfAborted()

			// Mastra can skip input validation when resuming an existing tool call.
			let { text } = inputSchema.parse(input)
			let hits = await abortable(signal, search(text, signal))
			signal.throwIfAborted()

			// Mastra can include rejected output and thrown error messages in the next model prompt.
			try {
				let results = hits.map((hit) => {
					let { id: passageId, text: content } = passage(hit)

					return metadata
						? { id: passageId, text: content, metadata: metadata(hit) }
						: { id: passageId, text: content }
				})

				return outputSchema.parse(results)
			} catch {
				throw new TypeError('Invalid YDB search result projection')
			}
		},
	})
}

export { YDBVector, type YDBVectorOptions } from './vector.js'
