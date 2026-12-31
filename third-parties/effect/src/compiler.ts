import { type QueryParameters, identifier } from '@ydbjs/query'
import { Statement } from 'effect/sql'

let parameterPrefix = '__ydbjs_p'

function placeholder(index: number) {
	return '$' + parameterPrefix + index
}

export function bind(params: readonly unknown[]): QueryParameters {
	let bindings: Record<string, QueryParameters[string]> = {}
	for (let i = 0; i < params.length; i++) {
		bindings[placeholder(i + 1)] = params[i] as QueryParameters[string]
	}
	return bindings
}

let yql = Statement.makeCompiler({
	// Effect 4.2 restricts dialect names to its bundled drivers.
	dialect: 'yql' as Statement.Dialect,
	placeholder,
	onIdentifier: (name) => identifier(name).toString(),
	onRecordUpdate(placeholders, alias, columns, values, returning) {
		let text = `(VALUES ${placeholders}) AS ${alias}${columns}`
		let params = values.flat()
		if (returning) {
			text += ' RETURNING ' + returning[0]
			params.push(...returning[1])
		}
		return [text, params]
	},
	onCustom() {
		throw new TypeError('The YDB driver does not support custom SQL fragments.')
	},
})

export let compiler: Statement.Compiler = {
	dialect: yql.dialect,
	get withoutTransform() {
		return this
	},
	compile(statement, withoutTransform) {
		let segments: Statement.Segment[] | undefined
		let explicit = 0
		for (let i = 0; i < statement.segments.length; i++) {
			let segment = statement.segments[i]!
			// Effect renders empty IN lists as SELECT NULL WHERE 1=0. YQL requires FROM with WHERE.
			if (segment['_tag'] === 'ArrayHelper' && segment.value.length === 0) {
				segments ??= statement.segments.slice()
				segments[i] = Statement.literal('[]')
			}
			// Literal parameters bypass Effect's placeholder counter.
			if (segment['_tag'] === 'Literal' && segment.params?.length) {
				if (explicit)
					throw new TypeError('Cannot combine parameterized sql.unsafe fragments.')
				explicit = segment.params.length
			}
		}
		let compiled = yql.compile(
			segments ? Statement.fragment(segments) : statement,
			withoutTransform
		)
		let [text, params] = compiled
		if (explicit && explicit !== params.length) {
			throw new TypeError('Cannot mix sql.unsafe parameters with interpolated values.')
		}
		if (explicit || !params.length) return compiled

		// Local YQL assignments and lambda arguments can silently shadow a wire
		// parameter, including through a quoted identifier or a nested fragment.
		let occurrences = 0
		let offset = text.indexOf(parameterPrefix)
		while (offset !== -1) {
			occurrences++
			offset = text.indexOf(parameterPrefix, offset + parameterPrefix.length)
		}
		if (occurrences !== params.length) {
			throw new TypeError('The __ydbjs_p prefix is reserved for interpolated parameters.')
		}

		// Query Service cannot infer Null or List<Null> from the wire types alone.
		let declarations = ''
		for (let i = 0; i < params.length; i++) {
			let value = params[i]
			if (value === null) declarations += `DECLARE ${placeholder(i + 1)} AS Null;\n`
			else if (Array.isArray(value) && value.length === 0) {
				declarations += `DECLARE ${placeholder(i + 1)} AS List<Null>;\n`
			}
		}
		return declarations ? [declarations + text, params] : compiled
	},
}
