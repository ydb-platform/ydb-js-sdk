import { Column, SQL } from 'drizzle-orm'

// YQL can bind even a qualified ORDER BY column to a projection with the same name.
export function orderColumns(chunks: readonly unknown[], visit: (column: Column) => void) {
	for (let chunk of chunks) {
		if (chunk instanceof Column && !chunk.isAlias) visit(chunk)
		else if (chunk instanceof SQL) orderColumns(chunk.queryChunks, visit)
		else if (Array.isArray(chunk)) orderColumns(chunk, visit)
	}
}
