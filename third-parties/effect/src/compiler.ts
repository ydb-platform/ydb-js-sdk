import { type QueryParameters, identifier } from '@ydbjs/query'
import { Statement } from 'effect/sql'

function placeholder(index: number) {
	return `$p${index}`
}

export function bind(params: readonly unknown[]): QueryParameters {
	let bindings: Record<string, QueryParameters[string]> = {}
	for (let i = 0; i < params.length; i++) {
		bindings[placeholder(i)] = params[i] as QueryParameters[string]
	}
	return bindings
}

let yql = Statement.makeCompiler({
	// Effect 4.2 restricts dialect names to its bundled drivers.
	dialect: 'yql' as Statement.Dialect,
	placeholder: (index) => placeholder(index - 1),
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
		let hasVariables = false
		for (let i = 0; i < statement.segments.length; i++) {
			let segment = statement.segments[i]!
			// Effect renders empty IN lists as SELECT NULL WHERE 1=0. YQL requires FROM with WHERE.
			if (segment['_tag'] === 'ArrayHelper' && segment.value.length === 0) {
				segments ??= statement.segments.slice()
				segments[i] = Statement.literal('[]')
			}
			if (segment['_tag'] === 'Literal') {
				hasVariables ||= segment.value.includes('$')
				// Literal parameters bypass Effect's placeholder counter.
				if (!segment.params?.length) continue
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
		if (hasVariables) {
			let occurrences = 0
			for (let match of text.matchAll(/\$\s*`?p(0|[1-9]\d*)\b/g)) {
				if (Number(match[1]) < params.length) occurrences++
			}
			if (occurrences !== params.length) {
				throw new TypeError(
					'YQL variable names used for interpolated parameters are reserved.'
				)
			}
		}

		// Query Service cannot infer Null or List<Null> from the wire types alone.
		let declarations = ''
		for (let i = 0; i < params.length; i++) {
			let value = params[i]
			if (value === null) declarations += `DECLARE ${placeholder(i)} AS Null;\n`
			else if (Array.isArray(value) && value.length === 0) {
				declarations += `DECLARE ${placeholder(i)} AS List<Null>;\n`
			}
		}
		return declarations ? [declarations + text, params] : compiled
	},
}
