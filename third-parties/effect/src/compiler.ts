import { type QueryParameters, identifier } from '@ydbjs/query'
import { parameterName } from '@ydbjs/query/interop'
import { Statement } from 'effect/sql'

export function bind(params: readonly unknown[]): QueryParameters {
	let bindings: Record<string, QueryParameters[string]> = {}
	for (let i = 0; i < params.length; i++) {
		bindings[parameterName(i)] = params[i] as QueryParameters[string]
	}
	return bindings
}

let yql = Statement.makeCompiler({
	// Effect 4.2 restricts dialect names to its bundled drivers.
	dialect: 'yql' as Statement.Dialect,
	placeholder: (index) => parameterName(index - 1),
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
		let explicitCount = 0
		for (let i = 0; i < statement.segments.length; i++) {
			let segment = statement.segments[i]!
			// Effect renders empty IN lists as SELECT NULL WHERE 1=0. YQL requires FROM with WHERE.
			if (segment['_tag'] === 'ArrayHelper' && segment.value.length === 0) {
				segments ??= statement.segments.slice()
				segments[i] = Statement.literal('[]')
			}
			// Literal parameters bypass Effect's placeholder counter.
			if (segment['_tag'] === 'Literal' && segment.params?.length) {
				if (explicitCount)
					throw new TypeError('Cannot combine parameterized sql.unsafe fragments.')
				explicitCount = segment.params.length
			}
		}
		let compiled = yql.compile(
			segments ? Statement.fragment(segments) : statement,
			withoutTransform
		)
		if (explicitCount && explicitCount !== compiled[1].length) {
			throw new TypeError('Cannot mix sql.unsafe parameters with interpolated values.')
		}
		return compiled
	},
}
